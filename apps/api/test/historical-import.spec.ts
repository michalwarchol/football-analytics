import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrismaClient } from "@football-analytics/database";
import { ProviderRequestError } from "../src/ingestion/footystats/client.js";
import { parseHistoricalImportConfig, readHistoricalImportConfig } from "../src/ingestion/historical/config.js";
import { buildDiscoveryManifest, formatProviderSeasonYear } from "../src/ingestion/historical/discovery.js";
import { commandArgs } from "../src/cli/historical-commands.js";
import { buildCoverageReport, classifySeasonCoverage } from "../src/ingestion/historical/coverage.js";
import { buildImportPlan, runHistoricalBackfill, type SeasonPageSource } from "../src/ingestion/historical/engine.js";
import type { SeasonDiscoveryManifest } from "../src/ingestion/historical/discovery.js";
import type { HistoricalImportConfig } from "../src/ingestion/historical/config.js";

const prisma = createPrismaClient();
const silent = { info() {}, error() {} };
const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/ingestion/fixtures/footystats-league-matches-page.json",
);
const configPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../config/historical-import.json",
);

const sampleMatch = (): Record<string, unknown> => {
  const payload = JSON.parse(readFileSync(fixturePath, "utf8")) as { data: Record<string, unknown>[] };
  return structuredClone(payload.data[0]!);
};

function testConfig(overrides: Partial<HistoricalImportConfig> = {}): HistoricalImportConfig {
  return {
    ...parseHistoricalImportConfig({
      provider: "footystats",
      competitions: [{ name: "Premier League", country: "England" }],
      startSeason: "2018/2019",
      endSeason: "2019/2020",
      includeMatchStatistics: true,
      includeTeamStatistics: true,
      includePlayerStatistics: false,
      includeOdds: true,
      dryRun: true,
    }),
    ...overrides,
  };
}

function leagues(): unknown[] {
  return [
    {
      name: "England Premier League",
      country: "England",
      league_name: "Premier League",
      season: [
        { id: 1625, year: 20182019 },
        { id: 9001, year: 20192020 },
        { id: 11, year: 20142015 },
        { id: 12, year: 20182020 },
      ],
    },
    {
      name: "Italy Serie A",
      country: "Italy",
      league_name: "Serie A",
      season: [{ id: 68, year: 20162017 }],
    },
    {
      name: "Brazil Serie A",
      country: "Brazil",
      league_name: "Serie A",
      season: [{ id: 101, year: 2016 }],
    },
  ];
}

function manifestFor(config: HistoricalImportConfig): SeasonDiscoveryManifest {
  return buildDiscoveryManifest({
    leagues: leagues(),
    config,
    retrievedAt: "2026-11-01T00:00:00.000Z",
  });
}

function sourceFrom(matchesBySeason: Record<string, unknown[]>): SeasonPageSource & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async fetchSeasonMatches(seasonId) {
      calls.push(seasonId);
      const matches = matchesBySeason[seasonId] ?? [];
      return {
        matches,
        pages: 1,
        fetchedAt: "2026-11-01T00:00:00.000Z",
        pagesExpected: 1,
        providerTotalResults: matches.length,
      };
    },
  };
}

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
      "TeamMappingReview",
      "Match",
      "Player",
      "Team",
      "Season",
      "Competition",
      "DataSource"
    RESTART IDENTITY CASCADE
  `);
}

describe("historical import configuration and discovery", () => {
  it("validates the repository configuration and keeps dry-run as the default", async () => {
    const config = await readHistoricalImportConfig(configPath);
    expect(config.provider).toBe("footystats");
    expect(config.dryRun).toBe(true);
    expect(config.includePlayerStatistics).toBe(false);
    expect(config.competitions.map((competition) => competition.name)).toEqual([
      "Premier League",
      "La Liga",
      "Serie A",
      "Bundesliga",
      "Ligue 1",
    ]);
    expect(config.competitions.every((competition) => competition.country)).toBe(true);
    expect(() => parseHistoricalImportConfig({ provider: "footystats", competitions: [], startSeason: "2018/2019", endSeason: "2017/2018" })).toThrow(
      /invalid|earlier/i,
    );
  });

  it("copies season ids from the provider payload and reports missing seasons", () => {
    expect(formatProviderSeasonYear(20182019)).toEqual({ name: "2018/2019" });
    expect(formatProviderSeasonYear(2016)).toEqual({ name: "2016" });
    expect(formatProviderSeasonYear(20182020)).toEqual({ error: expect.stringContaining("consecutive") });
    const manifest = manifestFor(testConfig());
    const premier = manifest.competitions[0];
    expect(premier?.providerCompetitionId).toBeNull();
    expect(premier?.seasons.find((season) => season.name === "2018/2019")).toMatchObject({
      providerSeasonId: "1625",
      availability: "AVAILABLE",
    });
    expect(premier?.seasons.find((season) => season.name === "2014/2015")?.availability).toBe("OUT_OF_RANGE");
    expect(premier?.seasons.find((season) => season.providerYear === 20182020)?.providerSeasonId).toBeNull();
    expect(JSON.stringify(manifest)).not.toContain("apiKey");
  });

  it("accepts the pnpm argument separator", () => {
    expect(commandArgs(["--", "--dry-run"])).toEqual(["--dry-run"]);
    expect(commandArgs(["--execute"])).toEqual(["--execute"]);
  });

  it("does not choose between two leagues that share a name", () => {
    const manifest = buildDiscoveryManifest({
      leagues: leagues(),
      config: parseHistoricalImportConfig({
        provider: "footystats",
        competitions: ["Serie A"],
        startSeason: "2016/2017",
        endSeason: "2016/2017",
      }),
      retrievedAt: "2026-11-01T00:00:00.000Z",
    });
    expect(manifest.competitions[0]?.availability).toBe("AMBIGUOUS");
    expect(manifest.competitions[0]?.seasons).toEqual([]);
    expect(manifest.competitions[0]?.candidates.map((candidate) => candidate.country).sort()).toEqual(["Brazil", "Italy"]);
  });
});

describe("historical backfill", () => {
  beforeEach(truncate);
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("plans a dry run without calling league-matches", async () => {
    const config = testConfig();
    const manifest = manifestFor(config);
    const source = sourceFrom({});
    const report = await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: false,
      source,
      logger: silent,
    });
    expect(source.calls).toEqual([]);
    expect(report.executed).toBe(false);
    expect(report.plan.seasons.map((season) => season.providerSeasonId ?? season.seasonExternalId)).toEqual(["1625", "9001"]);
    expect(report.plan.estimatedLeagueMatchRequests).toBe(2);
    expect(await prisma.match.count()).toBe(0);
  });

  it("imports two seasons, resumes without repeating a completed season, and stays idempotent", async () => {
    const config = testConfig();
    const manifest = manifestFor(config);
    const second = {
      ...sampleMatch(),
      id: 900100,
      season: "2019/2020",
      competition_id: 9001,
      date_unix: 1565377200,
    };
    const source = sourceFrom({ "1625": [sampleMatch()], "9001": [second] });
    const first = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(first.results.map((result) => result.status)).toEqual(["COMPLETED", "COMPLETED"]);
    expect(first.results[0]?.providerRequests).toBe(1);
    expect((first.results[0]?.fixturesInserted ?? 0) + (first.results[0]?.fixturesUpdated ?? 0)).toBe(1);
    expect(await prisma.match.count()).toBe(2);
    const callsAfterFirst = source.calls.length;
    const secondRun = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(source.calls).toHaveLength(callsAfterFirst);
    expect(secondRun.results.every((result) => result.status === "SKIPPED")).toBe(true);
    expect(secondRun.results[0]?.providerRequests).toBe(0);
    expect(secondRun.results[0]?.fixturesInserted).toBeNull();
    expect(await prisma.match.count()).toBe(2);
    const checkpoints = await prisma.historicalImportCheckpoint.findMany();
    expect(checkpoints.every((checkpoint) => checkpoint.status === "COMPLETED")).toBe(true);
    expect(checkpoints.some((checkpoint) => checkpoint.pagesCompleted < (checkpoint.pagesExpected ?? 1))).toBe(false);
  });

  it("does not mark a season complete when a page is missing", async () => {
    const config = testConfig({ endSeason: "2018/2019" });
    const manifest = manifestFor(config);
    const source: SeasonPageSource = {
      async fetchSeasonMatches() {
        return {
          matches: [sampleMatch()],
          pages: 1,
          fetchedAt: "2026-11-01T00:00:00.000Z",
          pagesExpected: 3,
          providerTotalResults: 1,
        };
      },
    };
    const report = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(report.results[0]?.status).toBe("PARTIAL");
    const checkpoint = await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES" } });
    expect(checkpoint.status).toBe("PARTIAL");
    expect(checkpoint.pagesCompleted).toBe(0);
  });

  it("stops after HTTP 429 and records a failed attempt", async () => {
    const config = testConfig();
    const manifest = manifestFor(config);
    const calls: string[] = [];
    const source: SeasonPageSource = {
      async fetchSeasonMatches(seasonId) {
        calls.push(seasonId);
        throw new ProviderRequestError("FootyStats temporary failure (429): slow down", 429, 3);
      },
    };
    const report = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(calls).toEqual(["1625"]);
    expect(report.results[0]?.status).toBe("FAILED");
    expect(report.stoppedReason).toContain("429");
    const attempts = await prisma.historicalImportAttempt.count();
    expect(attempts).toBeGreaterThan(0);
  });

  it("continues after a non-auth failure and can resume the failed season", async () => {
    const config = testConfig();
    const manifest = manifestFor(config);
    let failFirst = true;
    const source: SeasonPageSource = {
      async fetchSeasonMatches(seasonId) {
        if (seasonId === "1625" && failFirst) {
          throw new ProviderRequestError("FootyStats temporary failure (503): unavailable", 503, 3);
        }
        const match = seasonId === "1625" ? sampleMatch() : { ...sampleMatch(), id: 900100, season: "2019/2020", competition_id: 9001, date_unix: 1565377200 };
        return {
          matches: [match],
          pages: 1,
          fetchedAt: "2026-11-01T00:00:00.000Z",
          pagesExpected: 1,
          providerTotalResults: 1,
        };
      },
    };
    const first = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(first.results.map((result) => result.status)).toEqual(["FAILED", "COMPLETED"]);
    failFirst = false;
    const resumed = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(resumed.results.map((result) => `${result.seasonExternalId}:${result.status}`)).toEqual([
      "1625:COMPLETED",
      "9001:SKIPPED",
    ]);
    expect(await prisma.match.count()).toBe(2);
  });

  it("leaves an interrupted season incomplete and resumes only that season", async () => {
    const config = testConfig();
    const manifest = manifestFor(config);
    const calls: string[] = [];
    const abort = new AbortController();
    const source: SeasonPageSource = {
      async fetchSeasonMatches(seasonId) {
        calls.push(seasonId);
        const match = seasonId === "1625" ? sampleMatch() : { ...sampleMatch(), id: 900100, season: "2019/2020", competition_id: 9001, date_unix: 1565377200 };
        return {
          matches: [match],
          pages: 1,
          fetchedAt: "2026-11-01T00:00:00.000Z",
          pagesExpected: 1,
          providerTotalResults: 1,
        };
      },
    };
    const interrupted = await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      source,
      signal: abort.signal,
      beforeSeason(target) {
        if (target.seasonExternalId === "9001") {
          abort.abort();
        }
      },
      logger: silent,
    });
    expect(interrupted.stoppedReason).toContain("interrupted");
    expect(calls).toEqual(["1625"]);
    expect(await prisma.match.count()).toBe(1);
    const resumed = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(resumed.results.map((result) => `${result.seasonExternalId}:${result.status}`)).toEqual([
      "1625:SKIPPED",
      "9001:COMPLETED",
    ]);
    expect(calls).toEqual(["1625", "9001"]);
  });

  it("updates a rescheduled match and keeps missing statistics null", async () => {
    const config = testConfig({ endSeason: "2018/2019" });
    const manifest = manifestFor(config);
    const original = sampleMatch();
    delete original.team_a_xg;
    delete original.team_b_xg;
    let kickoff = Number(original.date_unix);
    const source: SeasonPageSource = {
      async fetchSeasonMatches() {
        return {
          matches: [{ ...original, date_unix: kickoff }],
          pages: 1,
          fetchedAt: "2026-11-01T00:00:00.000Z",
          pagesExpected: 1,
          providerTotalResults: 1,
        };
      },
    };
    await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    const stored = await prisma.match.findFirstOrThrow();
    const statistics = await prisma.matchStatistics.findMany({ where: { matchId: stored.id } });
    expect(statistics.length).toBeGreaterThan(0);
    expect(statistics.every((row) => row.xG === null && row.xGA === null)).toBe(true);
    const odds = await prisma.oddsSnapshot.findMany({ where: { matchId: stored.id } });
    expect(odds.length).toBeGreaterThan(0);
    expect(odds.every((row) => row.timingKnown === false)).toBe(true);
    await prisma.historicalImportCheckpoint.updateMany({ data: { status: "PARTIAL", pagesCompleted: 0 } });
    kickoff += 86_400;
    await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    const matches = await prisma.match.findMany();
    expect(matches).toHaveLength(1);
    expect(matches[0]?.kickoffTime.toISOString()).not.toBe(stored.kickoffTime.toISOString());
  });

  it("does not merge two provider team ids that share a name", async () => {
    const config = testConfig({ endSeason: "2018/2019" });
    const manifest = manifestFor(config);
    const duplicateName = { ...sampleMatch(), id: 777001, homeID: 999001, home_name: "Manchester United" };
    const source = sourceFrom({ "1625": [sampleMatch(), duplicateName] });
    const report = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(report.results[0]?.status).toBe("COMPLETED");
    const teams = await prisma.team.findMany({ where: { name: "Manchester United" } });
    expect(teams).toHaveLength(2);
    const mappings = await prisma.providerEntityMapping.findMany({
      where: { entityType: "TEAM", externalId: { in: ["149", "999001"] } },
    });
    expect(new Set(mappings.map((mapping) => mapping.teamId)).size).toBe(2);
  });

  it("refuses to execute a player-statistics import", async () => {
    const config = testConfig({ includePlayerStatistics: true });
    const manifest = manifestFor(config);
    const source = sourceFrom({ "1625": [sampleMatch()] });
    await expect(
      runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent }),
    ).rejects.toThrow(/league-players/);
    expect(source.calls).toEqual([]);
  });

  it("reports coverage without treating a missing statistic as zero", async () => {
    const empty = classifySeasonCoverage({
      competitionName: "Premier League",
      country: "England",
      seasonName: "2019/2020",
      importedMatches: 0,
      expectedMatches: null,
      finishedMatches: 0,
      reliableKickoffMatches: 0,
      completeResultMatches: 0,
      matchesWithXg: 0,
      matchesWithXga: 0,
      matchesWithShots: 0,
      matchesWithShotsOnTarget: 0,
      matchesWithCorners: 0,
      matchesWithExplicitZeroXg: 0,
      matchesWithPlayerStatistics: 0,
      matchesWithOdds: 0,
      oddsRecords: 0,
      verifiedOddsCaptureRecords: 0,
      checkpointStatus: null,
    });
    expect(empty.status).toBe("NOT_IMPORTED");
    const failed = classifySeasonCoverage({ ...empty, checkpointStatus: "FAILED" });
    expect(failed.status).toBe("FAILED");

    const config = testConfig();
    const manifest = manifestFor(config);
    await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      seasonNames: ["2018/2019"],
      source: sourceFrom({ "1625": [sampleMatch()] }),
      logger: silent,
    });
    const report = await buildCoverageReport(prisma, { manifest, generatedAt: "2026-11-01T00:00:00.000Z" });
    const imported = report.seasons.find((season) => season.seasonName === "2018/2019");
    expect(imported?.importedMatches).toBe(1);
    expect(imported?.percentages.xg).toBe(100);
    expect(imported?.percentages.verifiedOddsCapture).toBe(0);
    expect(imported?.status).toBe("COMPLETE_WITH_LIMITATIONS");
    const pending = report.seasons.find((season) => season.seasonName === "2019/2020");
    expect(pending?.status).toBe("NOT_IMPORTED");
    const plan = await buildImportPlan(prisma, { config, manifest, dataSourceId: (await prisma.dataSource.findFirstOrThrow()).id });
    expect(plan.seasons.find((season) => season.seasonName === "2018/2019")?.skip).toBe(true);
  });

  it("keeps a successful synchronization fresh when the fixture state is unchanged", async () => {
    const config = testConfig({ endSeason: "2018/2019" });
    const manifest = manifestFor(config);
    const match = sampleMatch();
    let fetchedAt = "2026-11-02T22:54:08.982Z";
    const source: SeasonPageSource = {
      async fetchSeasonMatches() {
        return { matches: [structuredClone(match)], pages: 1, fetchedAt, pagesExpected: 1, providerTotalResults: 1 };
      },
    };
    const first = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, refreshCompleted: true, logger: silent });
    expect(first.results[0]?.status).toBe("COMPLETED");
    expect(first.results[0]?.fixturesInserted).toBe(1);
    const before = await prisma.matchObservation.findFirstOrThrow();
    const firstSummary = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "1625" } })).summary,
    );
    fetchedAt = "2026-11-05T11:10:09.000Z";
    const second = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, refreshCompleted: true, logger: silent });
    expect(second.results[0]?.status).toBe("COMPLETED");
    expect(second.results[0]?.fixturesInserted).toBe(0);
    expect(second.results[0]?.fixturesUpdated).toBe(0);
    expect(await prisma.matchObservation.count()).toBe(1);
    const after = await prisma.matchObservation.findFirstOrThrow();
    expect(after.firstObservedAt.toISOString()).toBe(before.firstObservedAt.toISOString());
    expect(after.fetchedAt.toISOString()).toBe(before.fetchedAt.toISOString());
    const summary = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "1625" } })).summary,
    );
    expect(summary.lastSuccessfulValidatedFetchAt).toBe("2026-11-05T11:10:09.000Z");
    expect(summary.lastChangedDataAt).toBe(firstSummary.lastChangedDataAt);
    expect(summary.lastSuccessfulCompleteSyncAt).not.toBe(firstSummary.lastSuccessfulCompleteSyncAt);
    expect(summary.completionState).toBe("COMPLETED");
  });

  it("records changed fixture data without rewriting the original observation time", async () => {
    const config = testConfig({ endSeason: "2018/2019" });
    const manifest = manifestFor(config);
    const match = sampleMatch();
    let homeGoalCount = 2;
    let fetchedAt = "2026-11-02T22:54:08.982Z";
    const source: SeasonPageSource = {
      async fetchSeasonMatches() {
        return {
          matches: [{ ...structuredClone(match), homeGoalCount }],
          pages: 1,
          fetchedAt,
          pagesExpected: 1,
          providerTotalResults: 1,
        };
      },
    };
    await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, refreshCompleted: true, logger: silent });
    const original = await prisma.matchObservation.findFirstOrThrow();
    homeGoalCount = 4;
    fetchedAt = "2026-11-05T11:10:10.000Z";
    const refreshed = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, refreshCompleted: true, logger: silent });
    expect(refreshed.results[0]?.status).toBe("COMPLETED");
    expect((refreshed.results[0]?.fixturesUpdated ?? 0) + (refreshed.results[0]?.fixturesInserted ?? 0)).toBeGreaterThan(0);
    expect(await prisma.matchObservation.count()).toBe(2);
    const preserved = await prisma.matchObservation.findUniqueOrThrow({ where: { id: original.id } });
    expect(preserved.firstObservedAt.toISOString()).toBe(original.firstObservedAt.toISOString());
    const summary = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "1625" } })).summary,
    );
    expect(summary.lastChangedDataAt).toBe("2026-11-05T11:10:10.000Z");
    expect(summary.lastSuccessfulValidatedFetchAt).toBe("2026-11-05T11:10:10.000Z");
  });

  it("does not treat an empty or incomplete provider response as a successful sync", async () => {
    const config = testConfig({ endSeason: "2018/2019" });
    const manifest = manifestFor(config);
    const empty = await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      logger: silent,
      source: {
        async fetchSeasonMatches() {
          return { matches: [], pages: 1, fetchedAt: "2026-11-05T11:10:00.000Z", pagesExpected: 1, providerTotalResults: 0 };
        },
      },
    });
    expect(empty.results[0]?.status).not.toBe("COMPLETED");
    const failedSummary = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES" } })).summary,
    );
    expect(failedSummary.lastSuccessfulCompleteSyncAt).toBeUndefined();
    expect(failedSummary.validatedFetchAt).toBeUndefined();

    await truncate();
    const partial = await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      logger: silent,
      source: {
        async fetchSeasonMatches() {
          return {
            matches: [sampleMatch()],
            pages: 1,
            fetchedAt: "2026-11-05T11:10:00.000Z",
            pagesExpected: 3,
            providerTotalResults: 1,
          };
        },
      },
    });
    expect(partial.results[0]?.status).toBe("PARTIAL");
    const partialSummary = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES" } })).summary,
    );
    expect(partialSummary.lastSuccessfulCompleteSyncAt).toBeUndefined();
    expect(partialSummary.attemptedFetchAt).toBe("2026-11-05T11:10:00.000Z");
  });

  it("preserves the last successful sync when a later request fails or returns HTTP 429", async () => {
    const config = testConfig({ endSeason: "2018/2019" });
    const manifest = manifestFor(config);
    const fetchedAt = "2026-11-05T11:10:09.000Z";
    await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      refreshCompleted: true,
      logger: silent,
      source: {
        async fetchSeasonMatches() {
          return { matches: [sampleMatch()], pages: 1, fetchedAt, pagesExpected: 1, providerTotalResults: 1 };
        },
      },
    });
    const limited = await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      refreshCompleted: true,
      logger: silent,
      source: {
        async fetchSeasonMatches() {
          throw new ProviderRequestError("FootyStats temporary failure (429): slow down", 429, 3);
        },
      },
    });
    expect(limited.results[0]?.status).not.toBe("COMPLETED");
    expect(limited.stoppedReason).toContain("429");
    const summary = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "1625" } })).summary,
    );
    expect(summary.lastSuccessfulValidatedFetchAt).toBe(fetchedAt);
    expect(summary.completionState).not.toBe("COMPLETED");
    const invalid = await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      refreshCompleted: true,
      logger: silent,
      source: {
        async fetchSeasonMatches() {
          throw new Error("FootyStats response did not match the documented league-matches envelope");
        },
      },
    });
    expect(invalid.results[0]?.status).not.toBe("COMPLETED");
    const preserved = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "1625" } })).summary,
    );
    expect(preserved.lastSuccessfulValidatedFetchAt).toBe(fetchedAt);
    expect(preserved.lastSuccessfulCompleteSyncAt).toBe(summary.lastSuccessfulCompleteSyncAt);
  });

  it("refreshes one season checkpoint without moving another season's success time", async () => {
    const config = testConfig();
    const manifest = manifestFor(config);
    let fetchedAt = "2026-11-02T22:54:08.982Z";
    const source: SeasonPageSource = {
      async fetchSeasonMatches(seasonId) {
        const match =
          seasonId === "1625"
            ? sampleMatch()
            : { ...sampleMatch(), id: 900100, season: "2019/2020", competition_id: 9001, date_unix: 1565377200 };
        return { matches: [match], pages: 1, fetchedAt, pagesExpected: 1, providerTotalResults: 1 };
      },
    };
    const first = await runHistoricalBackfill(prisma, { config, manifest, execute: true, source, logger: silent });
    expect(first.results.map((result) => `${result.seasonExternalId}:${result.status}`)).toEqual([
      "1625:COMPLETED",
      "9001:COMPLETED",
    ]);
    const untouchedBefore = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "9001" } })).summary,
    );
    expect(untouchedBefore.lastSuccessfulValidatedFetchAt).toBe("2026-11-02T22:54:08.982Z");
    fetchedAt = "2026-11-05T11:10:12.000Z";
    const refreshed = await runHistoricalBackfill(prisma, {
      config,
      manifest,
      execute: true,
      refreshCompleted: true,
      seasonNames: ["2018/2019"],
      source,
      logger: silent,
    });
    expect(refreshed.results.map((result) => `${result.seasonExternalId}:${result.status}`)).toEqual(["1625:COMPLETED"]);
    const moved = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "1625" } })).summary,
    );
    const untouched = summaryOf(
      (await prisma.historicalImportCheckpoint.findFirstOrThrow({ where: { category: "MATCHES", seasonExternalId: "9001" } })).summary,
    );
    expect(moved.lastSuccessfulValidatedFetchAt).toBe("2026-11-05T11:10:12.000Z");
    expect(untouched.lastSuccessfulCompleteSyncAt).toBe(untouchedBefore.lastSuccessfulCompleteSyncAt);
    expect(untouched.lastSuccessfulValidatedFetchAt).toBe("2026-11-02T22:54:08.982Z");
  });
});

function summaryOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
