import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrismaClient } from "@football-analytics/database";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/configure-app.js";
import { warsawDayEndExclusive, warsawDayStart } from "../src/predictions/fixture-groups.js";
import { paginationLabel, turnPage, changePageSize } from "../../web/src/app/predictions/query.ts";

const prisma = createPrismaClient();

describe("prediction pagination helpers", () => {
  it("uses Europe/Warsaw day bounds and stable page labels", () => {
    expect(warsawDayStart("2026-11-07").toISOString()).toBe("2026-11-06T23:00:00.000Z");
    expect(warsawDayEndExclusive("2026-11-08").toISOString()).toBe("2026-11-08T23:00:00.000Z");
    expect(paginationLabel(1, 20, 148)).toBe("Showing 1–20 of 148 fixtures");
    expect(paginationLabel(8, 20, 148)).toBe("Showing 141–148 of 148 fixtures");
    expect(paginationLabel(9, 20, 148)).toBe("Showing 0 of 148 fixtures");
    expect(paginationLabel(1, 20, 0)).toBe("Showing 0 fixtures");
    expect(turnPage(1, 8, "next")).toBe(2);
    expect(turnPage(8, 8, "next")).toBe(8);
    expect(turnPage(2, 8, "previous")).toBe(1);
    expect(changePageSize(50)).toEqual({ page: 1, pageSize: 50 });
    expect(() => changePageSize(25)).toThrow(/10, 20, or 50/);
  });
});

describe("fixture grouped predictions", () => {
  let app: INestApplication;
  let premierId = "";
  let laligaId = "";
  let fullMatchId = "";

  beforeAll(async () => {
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
    const premier = await prisma.competition.create({ data: { name: "Premier League", country: "England", type: "LEAGUE" } });
    const laliga = await prisma.competition.create({ data: { name: "La Liga", country: "Spain", type: "LEAGUE" } });
    premierId = premier.id;
    laligaId = laliga.id;
    const premierSeason = await prisma.season.create({ data: { competitionId: premier.id, name: "2026/2027" } });
    const laligaSeason = await prisma.season.create({ data: { competitionId: laliga.id, name: "2026/2027" } });
    const models = await Promise.all(
      [
        ["xgboost_c", "1.0.0", "PRIMARY"],
        ["xgboost_c", "1.1.0", "SHADOW"],
        ["elo", "1.0.0", "PRIMARY"],
        ["elo", "1.1.0", "SHADOW"],
      ].map(([name, version]) =>
        prisma.deployedModel.create({
          data: {
            name: name!,
            version: version!,
            artifactFingerprint: `${name}-${version}`,
            featureSchemaVersion: "1.0.0",
            datasetVariant: "C",
            trainingPeriod: ["2016/2017"],
            hyperparameters: {},
            artifactRelativePath: `services/ml/artifacts/prospective/${name}/${version}`,
            sourceArtifactFingerprint: `${name}-${version}`,
            frozenAt: new Date("2026-11-01T00:00:00.000Z"),
          },
        }),
      ),
    );
    const fullKickoff = new Date("2026-11-07T15:00:00.000Z");
    const full = await createMatch(premierSeason.id, "Arsenal", "Chelsea", fullKickoff, "FINISHED", 2, 1);
    fullMatchId = full.id;
    await prisma.prospectiveOutcome.create({
      data: { matchId: full.id, status: "FINISHED", homeGoals: 2, awayGoals: 1, scoreSemantics: "REGULATION", eligible: true },
    });
    for (const model of models) {
      const shadow = model.version === "1.1.0";
      await createPrediction(full.id, model.id, "manual-daily-v1", fullKickoff, shadow ? "SHADOW" : "PRIMARY");
    }
    const oldKickoff = new Date("2026-11-06T12:00:00.000Z");
    await createPrediction(full.id, models[0]!.id, "manual-daily-v1", oldKickoff, "PRIMARY", "SUPERSEDED");
    const upcoming = await createMatch(premierSeason.id, "Liverpool", "Everton", new Date("2026-11-20T18:00:00.000Z"), "SCHEDULED", null, null);
    for (const model of models) {
      await createPrediction(upcoming.id, model.id, "manual-daily-v1", new Date("2026-11-20T18:00:00.000Z"), model.version === "1.1.0" ? "SHADOW" : "PRIMARY");
    }
    const spain = await createMatch(laligaSeason.id, "Barcelona", "Sevilla", new Date("2026-11-08T20:00:00.000Z"), "FINISHED", 0, 0);
    await prisma.prospectiveOutcome.create({
      data: { matchId: spain.id, status: "FINISHED", homeGoals: 0, awayGoals: 0, scoreSemantics: "REGULATION", eligible: true },
    });
    await createPrediction(spain.id, models[0]!.id, "manual-daily-v1", new Date("2026-11-08T20:00:00.000Z"), "PRIMARY");
    const cancelled = await createMatch(premierSeason.id, "Tottenham", "Brentford", new Date("2026-11-08T12:00:00.000Z"), "CANCELLED", null, null);
    await createPrediction(cancelled.id, models[0]!.id, "manual-daily-v1", new Date("2026-11-08T12:00:00.000Z"), "PRIMARY");
    await prisma.prospectiveOutcome.create({
      data: { matchId: cancelled.id, status: "CANCELLED", eligible: false, exclusionReason: "cancelled" },
    });
    const otherPolicy = await createMatch(premierSeason.id, "Newcastle", "Brighton", new Date("2026-11-21T15:00:00.000Z"), "SCHEDULED", null, null);
    await createPrediction(otherPolicy.id, models[0]!.id, "lead-24h", new Date("2026-11-21T15:00:00.000Z"), "PRIMARY");
    for (let index = 0; index < 22; index += 1) {
      const kickoff = new Date(Date.UTC(2026, 10, 22, index, 0, 0));
      const match = await createMatch(premierSeason.id, `Home ${index}`, `Away ${index}`, kickoff, "SCHEDULED", null, null);
      await createPrediction(match.id, models[0]!.id, "manual-daily-v1", kickoff, "PRIMARY");
    }
    app = await NestFactory.create(AppModule, { logger: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    await prisma.$disconnect();
  });

  it("paginates unique fixture groups and keeps every model on the same page", async () => {
    const first = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "upcoming",
      policy: "manual-daily-v1",
      page: 1,
      pageSize: 10,
      sort: "kickoff_asc",
    });
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(23);
    expect(first.body.page).toBe(1);
    expect(first.body.pageSize).toBe(10);
    expect(first.body.totalPages).toBe(3);
    expect(first.body.hasPrevious).toBe(false);
    expect(first.body.hasNext).toBe(true);
    expect(first.body.countUnit).toBe("fixture_groups");
    expect(first.body.data).toHaveLength(10);
    expect(first.body.data[0].homeTeamName).toBe("Liverpool");
    expect(first.body.data[0].predictions).toHaveLength(4);
    expect(first.body.data[0].modelVersions).toEqual(["elo 1.0.0", "elo 1.1.0", "xgboost_c 1.0.0", "xgboost_c 1.1.0"]);
    const last = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "upcoming",
      policy: "manual-daily-v1",
      page: 3,
      pageSize: 10,
      sort: "kickoff_asc",
    });
    expect(last.body.data).toHaveLength(3);
    expect(last.body.hasNext).toBe(false);
    expect(last.body.hasPrevious).toBe(true);
    const empty = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "upcoming",
      policy: "manual-daily-v1",
      page: 4,
      pageSize: 10,
    });
    expect(empty.body.data).toEqual([]);
    expect(empty.body.total).toBe(23);
    const again = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "upcoming",
      policy: "manual-daily-v1",
      page: 1,
      pageSize: 10,
      sort: "kickoff_asc",
    });
    expect(again.body.data.map((row: { groupId: string }) => row.groupId)).toEqual(
      first.body.data.map((row: { groupId: string }) => row.groupId),
    );
  });

  it("rejects invalid pagination and filters the full ledger", async () => {
    expect((await request(app.getHttpServer()).get("/api/predictions/fixtures").query({ page: 0 })).status).toBe(400);
    expect((await request(app.getHttpServer()).get("/api/predictions/fixtures").query({ pageSize: 15 })).status).toBe(400);
    expect((await request(app.getHttpServer()).get("/api/predictions/fixtures").query({ pageSize: 100 })).status).toBe(400);
    const weekend = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "all",
      from: "2026-11-07",
      to: "2026-11-08",
      pageSize: 50,
    });
    expect(weekend.body.total).toBe(3);
    const premierFinished = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "results",
      competitionId: premierId,
      policy: "manual-daily-v1",
      model: "xgboost_c",
      modelVersion: "1.1.0",
      from: "2026-11-07",
      to: "2026-11-08",
      matchStatus: "FINISHED",
      pageSize: 10,
    });
    expect(premierFinished.body.total).toBe(1);
    expect(premierFinished.body.data[0].matchId).toBe(fullMatchId);
    expect(premierFinished.body.data[0].predictions).toHaveLength(4);
    const matching = premierFinished.body.data[0].predictions.filter(
      (row: { matchesActiveFilter: boolean; modelVersion: string }) => row.matchesActiveFilter,
    );
    expect(matching).toHaveLength(1);
    expect(matching[0].modelVersion).toBe("1.1.0");
    const spain = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      competitionId: laligaId,
      view: "all",
      pageSize: 10,
    });
    expect(spain.body.total).toBe(1);
    expect(spain.body.data[0].missingModelVersions).toEqual(["elo 1.0.0", "elo 1.1.0", "xgboost_c 1.1.0"]);
    const shadow = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "results",
      role: "SHADOW",
      policy: "manual-daily-v1",
      pageSize: 10,
    });
    expect(shadow.body.data[0].predictions.some((row: { predictionRole: string }) => row.predictionRole === "PRIMARY")).toBe(true);
  });

  it("scores a finished fixture, skips a cancelled one, and keeps superseded kickoffs apart", async () => {
    const before = await prisma.prospectivePrediction.findFirstOrThrow({ where: { matchId: fullMatchId, recordStatus: "ACTIVE" } });
    const results = await request(app.getHttpServer()).get("/api/predictions/fixtures").query({
      view: "all",
      policy: "manual-daily-v1",
      pageSize: 50,
      sort: "kickoff_asc",
    });
    const groups = results.body.data.filter((row: { matchId: string }) => row.matchId === fullMatchId);
    expect(groups).toHaveLength(2);
    const current = groups.find((row: { predictionCount: number }) => row.predictionCount === 4);
    const previous = groups.find((row: { predictionCount: number }) => row.predictionCount === 1);
    expect(current.evaluationStatus).toBe("evaluated");
    expect(current.actualOutcome).toBe("H");
    expect(current.comparison[0].logLoss).toBeCloseTo(Math.log(2), 6);
    expect(current.comparison[0].brierScore).toBeCloseTo(0.38, 6);
    expect(current.comparison[0].modelVersion).toBeTruthy();
    expect(current.comparison[0].policyName).toBe("manual-daily-v1");
    expect(previous.supersessionStatus).toBe("superseded");
    expect(previous.scheduledKickoffTime).not.toBe(current.scheduledKickoffTime);
    const cancelled = results.body.data.find((row: { matchStatus: string }) => row.matchStatus === "CANCELLED");
    expect(cancelled.evaluationStatus).toBe("not_evaluable");
    expect(cancelled.comparison).toEqual([]);
    expect(cancelled.actualOutcome).toBeNull();
    const after = await prisma.prospectivePrediction.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.homeWinProbability.toNumber()).toBe(before.homeWinProbability.toNumber());
    expect(after.createdAt.toISOString()).toBe(before.createdAt.toISOString());
  });

  it("summarises unique fixtures independently of the page", async () => {
    const summary = await request(app.getHttpServer()).get("/api/predictions/summary").query({
      view: "all",
      policy: "manual-daily-v1",
      page: 2,
      pageSize: 10,
    });
    expect(summary.status).toBe(200);
    expect(summary.body.filtersIndependentOfPage).toBe(true);
    expect(summary.body.operationalPolicy).toBe("manual-daily-v1");
    expect(summary.body.fixtureGroups).toBe(27);
    expect(summary.body.predictionRows).toBe(22 + 4 + 4 + 1 + 1 + 1);
    expect(summary.body.fullModelCoverageFixtures).toBe(2);
    expect(summary.body.incompleteModelCoverageFixtures).toBe(25);
    const xgboost = summary.body.modelPerformance.find(
      (row: { modelName: string; modelVersion: string }) => row.modelName === "xgboost_c" && row.modelVersion === "1.1.0",
    );
    expect(xgboost.policyName).toBe("manual-daily-v1");
    expect(xgboost.predictionRole).toBe("SHADOW");
    expect(xgboost.evaluatedFixtures).toBe(1);
    expect(xgboost.logLoss).toBeCloseTo(Math.log(2), 6);
    expect(summary.body.statement).toContain("model version");
  });
});

async function createMatch(
  seasonId: string,
  home: string,
  away: string,
  kickoff: Date,
  status: "SCHEDULED" | "FINISHED" | "CANCELLED",
  homeGoals: number | null,
  awayGoals: number | null,
) {
  const homeTeam = await prisma.team.create({ data: { name: home } });
  const awayTeam = await prisma.team.create({ data: { name: away } });
  return prisma.match.create({
    data: {
      seasonId,
      homeTeamId: homeTeam.id,
      awayTeamId: awayTeam.id,
      kickoffTime: kickoff,
      kickoffPrecision: "INSTANT",
      status,
      homeGoals,
      awayGoals,
      scoreSemantics: status === "FINISHED" ? "REGULATION" : null,
    },
  });
}

async function createPrediction(
  matchId: string,
  deployedModelId: string,
  policyName: string,
  kickoff: Date,
  role: "PRIMARY" | "SHADOW",
  recordStatus: "ACTIVE" | "SUPERSEDED" = "ACTIVE",
) {
  return prisma.prospectivePrediction.create({
    data: {
      matchId,
      deployedModelId,
      policyName,
      leadTimeHours: 20,
      actualLeadHours: 20,
      scheduledKickoffTime: kickoff,
      createdAt: new Date(kickoff.getTime() - 20 * 60 * 60 * 1000),
      predictionCutoff: new Date(kickoff.getTime() - 20 * 60 * 60 * 1000),
      featureSchemaVersion: "1.0.0",
      featureSnapshotFingerprint: "feature",
      featureSnapshot: {},
      provenance: { prediction_role: role },
      freshnessStatus: "FRESH",
      freshnessDetail: {},
      timing: "ON_TIME",
      recordStatus,
      homeWinProbability: "0.50000000",
      drawProbability: "0.30000000",
      awayWinProbability: "0.20000000",
      warnings: [],
    },
  });
}
