import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrismaClient } from "@football-analytics/database";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/configure-app.js";
import { buildCurrentSeasonPlan } from "../src/ingestion/current/plan.js";
import { parseCurrentSeasonConfig } from "../src/ingestion/current/config.js";
import { buildDiscoveryManifest } from "../src/ingestion/historical/discovery.js";
import { parseHistoricalImportConfig } from "../src/ingestion/historical/config.js";
import { buildImportPlan } from "../src/ingestion/historical/engine.js";
import { finishCheckpoint, markCheckpointRunning } from "../src/ingestion/historical/checkpoints.js";
import { persistNormalizedDataset } from "../src/ingestion/persist.js";
import type { NormalizedDataset, NormalizedMatch } from "../src/ingestion/types.js";

const prisma = createPrismaClient();

function sampleMatch(fetchedAt: string, checksum = "checksum-1", kickoff = "2026-12-01T15:00:00.000Z"): NormalizedMatch {
  return {
    externalId: "m-2026",
    homeTeamExternalId: "home",
    awayTeamExternalId: "away",
    kickoffTime: kickoff,
    kickoffPrecision: "INSTANT",
    status: "SCHEDULED",
    homeGoals: null,
    awayGoals: null,
    venue: null,
    round: "1",
    statistics: [],
    odds: [],
    snapshots: [],
    raw: {
      category: "MATCH",
      externalId: "m-2026",
      payload: { id: "m-2026" },
      fetchedAt,
      sourceUpdatedAt: null,
      checksum,
    },
  };
}

function sampleDataset(matches: NormalizedMatch[]): NormalizedDataset {
  return {
    source: { identifier: "footystats", name: "FootyStats" },
    competition: { externalId: "premier-league", name: "Premier League", country: "England", type: "LEAGUE" },
    season: { externalId: "2627", name: "2026/2027" },
    teams: [
      { externalId: "home", name: "Arsenal", shortName: null, country: "England", foundedYear: null },
      { externalId: "away", name: "Chelsea", shortName: null, country: "England", foundedYear: null },
    ],
    matches,
    issues: [],
    rejectedRecords: 0,
  };
}

async function truncate(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      "ProspectivePrediction",
      "ProspectiveOutcome",
      "DeployedModel",
      "MatchObservation",
      "HistoricalImportAttempt",
      "HistoricalImportCheckpoint",
      "OddsSnapshot",
      "MatchStatistics",
      "PlayerMatchStatistics",
      "TeamStatisticsSnapshot",
      "PlayerAvailability",
      "RawProviderRecord",
      "ProviderEntityMapping",
      "DataIngestionRun",
      "Match",
      "Player",
      "Team",
      "TeamMappingReview",
      "Season",
      "Competition",
      "DataSource"
    RESTART IDENTITY CASCADE
  `);
}

describe("current-season plan", () => {
  it("does not invent a season that is absent from the manifest", () => {
    const config = parseCurrentSeasonConfig(JSON.parse(readFileSync(new URL("../../../config/current-season.json", import.meta.url), "utf8")));
    const manifest = buildDiscoveryManifest({
      leagues: [
        {
          name: "England Premier League",
          country: "England",
          league_name: "Premier League",
          season: [{ id: 1625, year: 20182019 }],
        },
      ],
      config: parseHistoricalImportConfig({
        provider: "footystats",
        competitions: [{ name: "Premier League", country: "England" }],
        startSeason: "2026/2027",
        endSeason: "2026/2027",
        includeMatchStatistics: true,
        includeTeamStatistics: true,
        includePlayerStatistics: false,
        includeOdds: false,
        dryRun: true,
      }),
      retrievedAt: "2026-11-01T12:00:00.000Z",
    });
    const plan = buildCurrentSeasonPlan({ config, leagueManifest: manifest, cupManifest: null });
    const premier = plan.competitions.find((item) => item.name === "Premier League");
    expect(premier?.availability).toBe("UNAVAILABLE");
    expect(premier?.providerSeasonId).toBeNull();
    expect(plan.competitions.find((item) => item.name === "FA Cup")?.availability).toBe("MANIFEST_MISSING");
    expect(plan.estimatedRequests).toBe(0);
  });

  it("plans an available current season without calling a provider", () => {
    const config = parseCurrentSeasonConfig({
      ...JSON.parse(readFileSync(new URL("../../../config/current-season.json", import.meta.url), "utf8")),
      cups: [],
    });
    const manifest = buildDiscoveryManifest({
      leagues: [
        {
          name: "England Premier League",
          country: "England",
          league_name: "Premier League",
          season: [{ id: 2627, year: 20262027 }],
        },
      ],
      config: parseHistoricalImportConfig({
        provider: "footystats",
        competitions: [{ name: "Premier League", country: "England" }],
        startSeason: "2026/2027",
        endSeason: "2026/2027",
        includeMatchStatistics: true,
        includeTeamStatistics: false,
        includePlayerStatistics: false,
        includeOdds: false,
        dryRun: true,
      }),
      retrievedAt: "2026-11-01T12:00:00.000Z",
    });
    const plan = buildCurrentSeasonPlan({ config, leagueManifest: manifest, cupManifest: { ...manifest, competitions: [] } });
    expect(plan.competitions.find((item) => item.name === "Premier League")).toMatchObject({
      availability: "AVAILABLE",
      providerSeasonId: "2627",
    });
  });
});

describe("prospective ledger", () => {
  let app: INestApplication;

  beforeAll(async () => {
    await truncate();
    app = await NestFactory.create(AppModule, { logger: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it("records fetch time separately from an unknown publication time and keeps the first observation", async () => {
    const firstMatch = sampleMatch("2026-11-01T12:00:00.000Z");
    await persistNormalizedDataset(prisma, sampleDataset([firstMatch]));
    const first = await prisma.matchObservation.findFirstOrThrow();
    expect(first.publishedAt).toBeNull();
    expect(first.fetchedAt.toISOString()).toBe("2026-11-01T12:00:00.000Z");
    await persistNormalizedDataset(prisma, sampleDataset([sampleMatch("2026-11-02T12:00:00.000Z", "checksum-2")]));
    expect(await prisma.matchObservation.count()).toBe(1);
    expect((await prisma.matchObservation.findFirstOrThrow()).firstObservedAt.toISOString()).toBe(first.firstObservedAt.toISOString());
    await persistNormalizedDataset(
      prisma,
      sampleDataset([sampleMatch("2026-11-03T12:00:00.000Z", "checksum-3", "2026-12-02T15:00:00.000Z")]),
    );
    expect(await prisma.matchObservation.count()).toBe(2);
  });

  it("refreshes a completed current-season checkpoint instead of skipping it", async () => {
    const source = await prisma.dataSource.upsert({
      where: { identifier: "footystats" },
      update: {},
      create: { identifier: "footystats", name: "FootyStats" },
    });
    const config = parseHistoricalImportConfig({
      provider: "footystats",
      competitions: [{ name: "Premier League", country: "England" }],
      startSeason: "2026/2027",
      endSeason: "2026/2027",
      includeMatchStatistics: false,
      includeTeamStatistics: false,
      includePlayerStatistics: false,
      includeOdds: false,
      dryRun: true,
    });
    const manifest = buildDiscoveryManifest({
      leagues: [
        {
          name: "England Premier League",
          country: "England",
          league_name: "Premier League",
          season: [{ id: 2627, year: 20262027 }],
        },
      ],
      config,
      retrievedAt: "2026-11-01T12:00:00.000Z",
    });
    const running = await markCheckpointRunning(prisma, {
      dataSourceId: source.id,
      competitionExternalId: manifest.competitions[0]!.competitionExternalId!,
      competitionName: "Premier League",
      competitionCountry: "England",
      seasonExternalId: "2627",
      seasonName: "2026/2027",
      category: "MATCHES",
      configFingerprint: (await buildImportPlan(prisma, { config, manifest, dataSourceId: source.id })).configFingerprint,
    });
    await finishCheckpoint(prisma, running.id, {
      status: "COMPLETED",
      pagesExpected: 1,
      pagesCompleted: 1,
      recordsPersisted: 1,
      providerTotalResults: 1,
      lastError: null,
      summary: {},
    });
    const refreshed = await buildImportPlan(prisma, {
      config,
      manifest,
      dataSourceId: source.id,
      refreshCompleted: true,
    });
    expect(refreshed.seasons[0]?.skip).toBe(false);
    expect(refreshed.seasons[0]?.requests).toBe(1);
  });

  it("stores probabilities once, rejects edits, and separates a cancelled result", async () => {
    await persistNormalizedDataset(prisma, sampleDataset([sampleMatch("2026-11-01T12:00:00.000Z")]));
    const competition = await prisma.competition.findFirstOrThrow({ where: { name: "Premier League" } });
    const season = await prisma.season.findFirstOrThrow({ where: { competitionId: competition.id, name: "2026/2027" } });
    const match = await prisma.match.findFirstOrThrow({ where: { seasonId: season.id } });
    const model = await prisma.deployedModel.create({
      data: {
        name: "xgboost_c",
        version: "1.0.0",
        artifactFingerprint: "abc",
        featureSchemaVersion: "1.0.0",
        datasetVariant: "C",
        trainingPeriod: ["2016/2017"],
        hyperparameters: { max_depth: 2 },
        artifactRelativePath: "services/ml/artifacts/prospective/xgboost_c/1.0.0",
        sourceArtifactFingerprint: "abc",
        frozenAt: new Date("2026-11-01T00:00:00.000Z"),
      },
    });
    const kickoff = new Date(Date.now() + 48 * 60 * 60 * 1000);
    await prisma.match.update({ where: { id: match.id }, data: { kickoffTime: kickoff, status: "SCHEDULED", homeGoals: null, awayGoals: null } });
    const created = await prisma.prospectivePrediction.create({
      data: {
        matchId: match.id,
        deployedModelId: model.id,
        policyName: "lead-24h",
        leadTimeHours: 24,
        actualLeadHours: 48,
        scheduledKickoffTime: kickoff,
        createdAt: new Date(),
        predictionCutoff: new Date(kickoff.getTime() - 24 * 60 * 60 * 1000),
        featureSchemaVersion: "1.0.0",
        featureSnapshotFingerprint: "feature",
        featureSnapshot: {},
        provenance: {},
        freshnessStatus: "UNVERIFIED",
        freshnessDetail: {},
        timing: "ON_TIME",
        homeWinProbability: "0.50000000",
        drawProbability: "0.25000000",
        awayWinProbability: "0.25000000",
        warnings: [],
      },
    });
    await expect(
      prisma.prospectivePrediction.update({
        where: { id: created.id },
        data: { homeWinProbability: "0.10000000" },
      }),
    ).rejects.toThrow(/immutable/);
    await expect(
      prisma.prospectivePrediction.create({
        data: {
          matchId: match.id,
          deployedModelId: model.id,
          policyName: "lead-24h",
          leadTimeHours: 24,
          actualLeadHours: 48,
          scheduledKickoffTime: kickoff,
          createdAt: new Date(),
          predictionCutoff: new Date(kickoff.getTime() - 24 * 60 * 60 * 1000),
          featureSchemaVersion: "1.0.0",
          featureSnapshotFingerprint: "feature-2",
          featureSnapshot: {},
          provenance: {},
          freshnessStatus: "UNVERIFIED",
          freshnessDetail: {},
          timing: "ON_TIME",
          homeWinProbability: "0.40000000",
          drawProbability: "0.30000000",
          awayWinProbability: "0.30000000",
          warnings: [],
        },
      }),
    ).rejects.toThrow(/ProspectivePrediction_identity/);
    await prisma.match.update({ where: { id: match.id }, data: { status: "CANCELLED" } });
    await prisma.prospectiveOutcome.create({
      data: {
        matchId: match.id,
        status: "CANCELLED",
        eligible: false,
        exclusionReason: "cancelled",
      },
    });
    const unchanged = await prisma.prospectivePrediction.findUniqueOrThrow({ where: { id: created.id } });
    expect(unchanged.homeWinProbability.toNumber()).toBeCloseTo(0.5);
    const listed = await request(app.getHttpServer()).get("/api/predictions");
    expect(listed.status).toBe(200);
    expect(listed.body.total).toBe(1);
    expect(listed.body.data[0].origin).toBe("PROSPECTIVE");
    expect(listed.body.data[0].homeTeamName).toBe("Arsenal");
    expect(listed.body.data[0].awayTeamName).toBe("Chelsea");
    expect(listed.body.data[0].competitionName).toBe("Premier League");
    expect(listed.body.data[0].evaluationEligible).toBe(false);
    expect(listed.body.data[0].predictionRole).toBe("PRIMARY");
    expect(listed.body.data[0].modelVersion).toBe("1.0.0");
    const opportunities = await request(app.getHttpServer()).get("/api/predictions/opportunities");
    expect(opportunities.status).toBe(200);
    expect(opportunities.body.scheduledAutomatically).toBe(false);
    expect(opportunities.body.policyName).toBe("manual-daily-v1");
    expect(Array.isArray(opportunities.body.fixtures)).toBe(true);
    const grouped = await request(app.getHttpServer()).get("/api/predictions/fixtures");
    expect(grouped.status).toBe(200);
    expect(grouped.body.data[0].matchId).toBe(listed.body.data[0].matchId);
    expect(grouped.body.data[0].homeTeamName).toBe("Arsenal");
    expect(grouped.body.data[0].awayTeamName).toBe("Chelsea");
    expect(grouped.body.data[0].predictions).toHaveLength(1);
    const evaluation = await request(app.getHttpServer()).get("/api/predictions/evaluation");
    expect(evaluation.body.kind).toBe("prospective");
    expect(evaluation.body.superiorityEstablished).toBe(false);
    expect(evaluation.body.completedMatches).toBe(0);
    const upcoming = await request(app.getHttpServer()).get("/api/fixtures/upcoming");
    expect(upcoming.status).toBe(200);
    const models = await request(app.getHttpServer()).get("/api/models/prospective");
    expect(models.body[0].name).toBe("xgboost_c");
  });
});
