import "reflect-metadata";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPrismaClient, Prisma } from "@football-analytics/database";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { AppModule } from "../src/app.module.js";
import { configureApp } from "../src/configure-app.js";
import { normalizeFootyStatsMatches } from "../src/ingestion/footystats/normalize.js";
import { persistNormalizedDataset } from "../src/ingestion/persist.js";

const prisma = createPrismaClient();
const context = {
  competition: {
    externalId: "premier-league",
    name: "Premier League",
    country: "England",
    type: "LEAGUE" as const,
  },
  seasonExternalId: "1625",
  seasonName: "2018/2019",
  fetchedAt: "2026-10-31T12:00:00.000Z",
};

async function truncate(): Promise<void> {
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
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

describe("database constraints", () => {
  beforeAll(truncate);

  it("rejects a match whose home and away teams are the same", async () => {
    const source = await prisma.dataSource.create({
      data: { identifier: "constraint-test", name: "Constraint test" },
    });
    const competition = await prisma.competition.create({
      data: { name: "Constraint League", country: "England", type: "LEAGUE" },
    });
    const season = await prisma.season.create({
      data: { competitionId: competition.id, name: "2024/2025" },
    });
    const team = await prisma.team.create({ data: { name: "Same Team" } });
    await expect(
      prisma.match.create({
        data: {
          seasonId: season.id,
          homeTeamId: team.id,
          awayTeamId: team.id,
          kickoffTime: new Date("2024-08-01T15:00:00.000Z"),
          kickoffPrecision: "INSTANT",
          status: "SCHEDULED",
        },
      }),
    ).rejects.toThrow(/Match_home_away_different_check/);
    await expect(
      prisma.providerEntityMapping.createMany({
        data: [
          {
            dataSourceId: source.id,
            entityType: "TEAM",
            externalId: "same",
            teamId: team.id,
          },
          {
            dataSourceId: source.id,
            entityType: "TEAM",
            externalId: "same",
            teamId: team.id,
          },
        ],
      }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  });
});

describe("idempotent persistence and API", () => {
  let app: INestApplication;
  let oddsSnapshots = 0;

  beforeAll(async () => {
    await truncate();
    const payload = JSON.parse(
      readFileSync(
        path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "../src/ingestion/fixtures/footystats-league-matches-page.json",
        ),
        "utf8",
      ),
    ) as { data: unknown[] };
    const dataset = normalizeFootyStatsMatches(payload.data, context);
    const firstOdds = dataset.matches.reduce((sum, match) => sum + match.odds.length, 0);
    const first = await persistNormalizedDataset(prisma, dataset);
    const second = await persistNormalizedDataset(prisma, dataset);
    expect(first.insertedRecords).toBe(2);
    expect(second.insertedRecords).toBe(0);
    expect(second.updatedRecords).toBe(0);
    expect(await prisma.match.count()).toBe(2);
    expect(await prisma.team.count()).toBe(4);
    expect(await prisma.season.count()).toBe(1);
    expect(await prisma.oddsSnapshot.count()).toBe(firstOdds);
    expect(await prisma.rawProviderRecord.count()).toBe(2);

    const withoutGoals = structuredClone(payload.data[0]) as Record<string, unknown>;
    delete withoutGoals.team_a_xg;
    delete withoutGoals.team_b_xg;
    withoutGoals.id = 999001;
    withoutGoals.date_unix = 1534100400;
    withoutGoals.awayID = 157;
    withoutGoals.away_name = "Newcastle United";
    const missing = normalizeFootyStatsMatches([withoutGoals], {
      ...context,
      fetchedAt: "2026-10-31T13:00:00.000Z",
    });
    await persistNormalizedDataset(prisma, missing);
    oddsSnapshots = await prisma.oddsSnapshot.count();
    expect(oddsSnapshots).toBe(firstOdds + missing.matches.reduce((sum, match) => sum + match.odds.length, 0));
    const stored = await prisma.matchStatistics.findFirst({
      where: { match: { mappings: { some: { externalId: "999001" } } }, team: { name: "Manchester United" } },
    });
    expect(stored?.xG).toBeNull();
    expect(stored?.xGA).toBeNull();
    expect(stored?.shots).toBe(7);

    app = await NestFactory.create(AppModule, { logger: false });
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    await prisma.$disconnect();
  });

  it("reports database health", async () => {
    const response = await request(app.getHttpServer()).get("/api/health");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: "ok", database: "up", service: "football-analytics-api" });
  });

  it("paginates matches and filters by team name", async () => {
    const page = await request(app.getHttpServer()).get("/api/matches").query({ page: 1, pageSize: 1 });
    expect(page.status).toBe(200);
    expect(page.body.data).toHaveLength(1);
    expect(page.body.total).toBe(3);
    expect(page.body.pageSize).toBe(1);

    const filtered = await request(app.getHttpServer())
      .get("/api/matches")
      .query({ search: "Leicester", pageSize: 10 });
    expect(filtered.status).toBe(200);
    expect(filtered.body.total).toBe(1);
    expect(filtered.body.data[0].awayTeam.name).toBe("Leicester City");
  });

  it("rejects an invalid page size", async () => {
    const response = await request(app.getHttpServer()).get("/api/matches").query({ pageSize: 500 });
    expect(response.status).toBe(400);
    expect(response.body.statusCode).toBe(400);
    expect(response.body.path).toContain("/api/matches");
  });

  it("returns overview counts from the database", async () => {
    const response = await request(app.getHttpServer()).get("/api/statistics/overview");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      competitions: 1,
      seasons: 1,
      teams: 4,
      matches: 3,
      finishedMatches: 3,
      upcomingMatches: 0,
      oddsSnapshots,
    });
    expect(response.body.lastSuccessfulIngestion).toMatchObject({
      dataSourceIdentifier: "footystats",
    });
  });

  it("lists competitions, teams, data sources, and ingestion runs", async () => {
    const competitions = await request(app.getHttpServer()).get("/api/competitions");
    expect(competitions.status).toBe(200);
    expect(competitions.body[0].name).toBe("Premier League");
    const competitionId = competitions.body[0].id as string;
    const seasons = await request(app.getHttpServer()).get(`/api/competitions/${competitionId}/seasons`);
    expect(seasons.body[0].name).toBe("2018/2019");
    expect(seasons.body[0].matchCount).toBe(3);

    const teams = await request(app.getHttpServer()).get("/api/teams").query({ search: "tottenham" });
    expect(teams.body.total).toBe(1);
    const teamId = teams.body.data[0].id as string;
    const team = await request(app.getHttpServer()).get(`/api/teams/${teamId}`);
    expect(team.body.matchCount).toBe(1);

    const sources = await request(app.getHttpServer()).get("/api/data-sources");
    expect(sources.body.some((source: { identifier: string }) => source.identifier === "footystats")).toBe(true);
    const runs = await request(app.getHttpServer()).get("/api/ingestion-runs");
    expect(runs.body.total).toBeGreaterThanOrEqual(3);
    expect(runs.body.data[0].status).toBe("SUCCEEDED");
  });
});
