import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseMaxTimeArguments } from "../src/ingestion/players/max-time-experiment/arguments.js";
import { CUTOFF_A, CUTOFF_B } from "../src/ingestion/players/max-time-experiment/format.js";
import { classifyMatchLevelEvidence, type MatchLevelEvidence } from "../src/ingestion/players/max-time-experiment/historical-evidence.js";
import {
  buildHistoricalSeasonPlan,
  compareAcquisitionStrategies,
  directoriesAreSeparate,
  resolveHistoricalSeason,
  validateHistoricalCutoffs,
} from "../src/ingestion/players/max-time-experiment/historical-plan.js";
import { runHistoricalSeasonExperiment } from "../src/ingestion/players/max-time-experiment/historical-run.js";
import type { ExperimentInventory, StoredExperimentPage } from "../src/ingestion/players/max-time-experiment/inventory.js";
import { CURRENT_SEASON_SCOPE, PREMIER_LEAGUE_2022_SCOPE } from "../src/ingestion/players/max-time-experiment/scope.js";
import type { SeasonFixture, SeasonResolution } from "../src/ingestion/players/max-time-experiment/types.js";

const SEASON_2022: SeasonResolution = {
  status: "FOUND",
  season: {
    competitionName: "Premier League",
    country: "England",
    seasonName: "2022/2023",
    providerSeasonId: "7704",
    internalSeasonId: "internal-2022",
  },
};

describe("historical season plan", () => {
  it("selects 2022/2023 without moving the stored 2026/2027 cutoffs", () => {
    expect(parseMaxTimeArguments(["--season", "2022/2023"])).toMatchObject({
      execute: false,
      seasonName: "2022/2023",
      cutoffA: "2022-10-01T00:00:00.000Z",
      cutoffB: "2023-03-01T00:00:00.000Z",
      authorizeHistorical: false,
    });
    expect(CUTOFF_A).toBe("2026-10-01T00:00:00.000Z");
    expect(CUTOFF_B).toBe("2026-11-01T00:00:00.000Z");
    expect(CURRENT_SEASON_SCOPE.seasonName).toBe("2026/2027");
    expect(() => parseMaxTimeArguments(["--season", "2022/2023", "--execute"])).toThrow(/authorize-historical/);
    expect(() => parseMaxTimeArguments(["--cutoff-a", "2022-10-01T00:00:00.000Z"])).toThrow(/2026\/2027/);
    expect(() => parseMaxTimeArguments(["--season", "2016/2017"])).toThrow(/configured/);
    expect(
      parseMaxTimeArguments([
        "--season",
        "2022/2023",
        "--cutoff-a",
        "2022-10-01T00:00:00.000Z",
        "--cutoff-b",
        "2023-03-01T00:00:00.000Z",
        "--complete-pages",
        "--budget",
        "5",
      ]),
    ).toMatchObject({ execute: false, completePages: true, budget: 5, authorizeHistorical: false });
    expect(() =>
      parseMaxTimeArguments(["--season", "2022/2023", "--complete-pages", "--execute", "--budget", "5"]),
    ).toThrow(/authorize-historical/);
    expect(() => parseMaxTimeArguments(["--season", "2022/2023", "--budget", "5"])).toThrow(/--budget/);
    expect(() =>
      parseMaxTimeArguments(["--season", "2022/2023", "--authorize-historical", "--complete-pages", "--budget", "5"]),
    ).toThrow(/--execute/);
  });

  it("accepts the two cutoffs only when both sit inside the stored fixture window", () => {
    const fixtures = kickoffs(["2022-08-05T19:00:00.000Z", "2022-10-01T00:00:00.000Z", "2023-03-01T12:00:00.000Z", "2023-05-28T15:30:00.000Z"]);
    const valid = validateHistoricalCutoffs({ scope: PREMIER_LEAGUE_2022_SCOPE, fixtures });
    expect(valid.status).toBe("PASS");
    expect(valid.windows.find((window) => window.label === "A")?.fixturesAtOrAfter).toBe(3);
    expect(valid.windows.find((window) => window.label === "A")?.fixturesBefore).toBe(1);
    expect(valid.windows.find((window) => window.label === "B")?.fixturesBefore).toBe(2);
    expect(validateHistoricalCutoffs({ scope: { ...PREMIER_LEAGUE_2022_SCOPE, cutoffA: "2022-08-01T00:00:00.000Z" }, fixtures }).status).toBe("FAIL");
    expect(validateHistoricalCutoffs({ scope: { ...PREMIER_LEAGUE_2022_SCOPE, cutoffB: "2023-06-01T00:00:00.000Z" }, fixtures }).status).toBe("FAIL");
    expect(validateHistoricalCutoffs({ scope: PREMIER_LEAGUE_2022_SCOPE, fixtures: [] }).status).toBe("UNVERIFIED");
    expect(() => parseMaxTimeArguments(["--season", "2022/2023", "--cutoff-a", "2022-10-01T00:00:00+01:00", "--cutoff-b", "2023-03-01T00:00:00.000Z"])).toThrow(/UTC/);
  });

  it("budgets two page-1 requests, reuses a cached page, and refuses the protected directory", () => {
    const plan = samplePlan();
    expect(plan.executionBlocked).toBe(false);
    expect(plan.seasonIdAgreement).toBe("MATCH");
    expect(plan.maximumSuccessfulRequests).toBe(2);
    expect(plan.maximumHttpAttemptsIncludingRetries).toBe(4);
    expect(plan.plannedPageOneRequests.map((request) => `${request.label}:${request.page}`)).toEqual(["A:1", "B:1"]);
    expect(plan.plannedPageOneRequests.every((request) => request.seasonId === "7704")).toBe(true);
    expect(plan.protectedExperimentResponsesReused).toBe(0);
    expect(plan.provenance.eligibleForTraining).toBe(false);
    expect(plan.provenance.publicationTimestampsFabricated).toBe(false);
    expect(plan.researchDataset.prospectivePredictionsModified).toBe(false);
    expect(plan.researchDataset.created).toBe(false);
    expect(plan.futureLeakage.endOfSeasonTotalUsableAsPrematchFeature).toBe(false);
    expect(plan.futureLeakage.fixtureKickoffIsPlayerParticipation).toBe(false);
    const cached = samplePlan({ inventory: inventoryWith(storedPage("7704", "A", "1664582400", PREMIER_LEAGUE_2022_SCOPE.cutoffA)) });
    expect(cached.plannedPageOneRequests.map((request) => request.label)).toEqual(["B"]);
    expect(cached.maximumSuccessfulRequests).toBe(1);
    const otherSeason = samplePlan({ inventory: inventoryWith(storedPage("17146", "A", "1790812800", CUTOFF_A)) });
    expect(otherSeason.cachedResponses).toEqual([]);
    expect(otherSeason.plannedPageOneRequests).toHaveLength(2);
    const overlap = samplePlan({ experimentDirectory: "/tmp/max-time", protectedExperimentDirectory: "/tmp/max-time" });
    expect(overlap.executionBlocked).toBe(true);
    expect(directoriesAreSeparate("/tmp/max-time-2022-2023", "/tmp/max-time")).toBe(true);
  });

  it("keeps a manifest disagreement and missing player-match evidence from becoming a verified total", () => {
    const conflict = resolveHistoricalSeason({ database: SEASON_2022, manifestProviderSeasonId: "9999" });
    expect(conflict.agreement).toBe("CONFLICT");
    expect(conflict.season.status).toBe("AMBIGUOUS");
    const evidence = unavailableEvidence();
    expect(evidence.startingLineups).toBe("UNAVAILABLE");
    expect(evidence.appearances).toBe("UNAVAILABLE");
    expect(evidence.minutesPlayed).toBe("UNAVAILABLE");
    expect(evidence.goals).toBe("UNAVAILABLE");
    expect(evidence.assists).toBe("UNAVAILABLE");
    expect(evidence.substitutions).toBe("UNAVAILABLE");
    expect(evidence.matchSpecificStatistics).toBe("UNAVAILABLE");
    expect(evidence.limitation).toMatch(/not player participation/);
    const plan = samplePlan();
    expect(plan.pointInTime.find((check) => check.id === "future_match_exclusion")?.status).toBe("UNVERIFIED");
    expect(plan.pointInTime.find((check) => check.id === "historical_team_membership")?.status).toBe("UNVERIFIED");
    expect(plan.pointInTime.find((check) => check.id === "reconstructed_snapshot_is_not_contemporaneous")?.status).toBe("PASS");
    expect(plan.evidence.rawMatchPayloads).toBe(380);
  });

  it("prices the hybrid next step below a per-player fixture sweep", () => {
    const strategies = compareAcquisitionStrategies({
      leagues: 5,
      completedSeasons: 10,
      matchesPerLeagueSeason: 380,
      observedPagesPerSnapshot: 3,
      observedResponseBytes: 2_280_323,
      observedResponseFiles: 6,
      validationCutoffs: 2,
      matchweeks: 38,
      illustrativePlayersPerSeason: 502,
      pageOneRequests: 2,
    });
    const hybrid = strategies.find((item) => item.id === "C_HYBRID");
    const snapshots = strategies.find((item) => item.id === "A_MAX_TIME_SNAPSHOTS");
    const matches = strategies.find((item) => item.id === "B_MATCH_APPEARANCES");
    expect(hybrid?.successfulRequests).toBe(2);
    expect(hybrid?.httpAttemptsIncludingRetries).toBe(4);
    expect(snapshots?.successfulRequests).toBe(300);
    expect(snapshots?.coverage).toMatch(/5700/);
    expect(matches?.coverage).toMatch(/9538000/);
    expect(matches?.successfulRequests).toBeNull();
  });

  it("does not call the provider, write the protected file, or mark predictions changed", async () => {
    const protectedDirectory = await mkdtemp(path.join(tmpdir(), "protected-max-time-"));
    const protectedFile = path.join(protectedDirectory, "stored.json");
    await writeFile(protectedFile, "{\"untouched\":true}\n", "utf8");
    let calls = 0;
    const result = await runHistoricalSeasonExperiment({
      execute: false,
      scope: PREMIER_LEAGUE_2022_SCOPE,
      database: SEASON_2022,
      manifestProviderSeasonId: "7704",
      fixtures: kickoffs(["2022-08-05T19:00:00.000Z", "2023-05-28T15:30:00.000Z"]),
      evidence: unavailableEvidence(),
      reportDirectory: await mkdtemp(path.join(tmpdir(), "historical-report-")),
      experimentDirectory: await mkdtemp(path.join(tmpdir(), "historical-experiment-")),
      protectedExperimentDirectory: protectedDirectory,
      observedResponseBytes: 2_280_323,
      observedResponseFiles: 6,
      illustrativePlayersPerSeason: 502,
      transport: {
        enforcesHttpBudget: true,
        mode: "allow-list",
        budget: {
          successfulRequestCap: 2,
          maxAttemptsPerRequest: 2,
          httpRequestCap: 4,
          refreshCompletedPages: false,
          allowedRequests: [],
        },
        attemptsUsed: () => 0,
        successfulSnapshots: () => 0,
        async leaguePlayers() {
          calls += 1;
          throw new Error("The dry run called FootyStats.");
        },
      },
    });
    expect(calls).toBe(0);
    expect(result.providerRequests).toBe(0);
    expect(result.productionWrites.prospectivePredictions).toBe(0);
    expect(result.productionWrites.playerSeasonStatistics).toBe(0);
    expect(await readFile(protectedFile, "utf8")).toBe("{\"untouched\":true}\n");
    expect(result.plan.commands.authorizedPageOne).toContain("--budget 2");
  });

  it("refuses an authorized run whose budget does not match the missing page-1 count", async () => {
    await expect(
      runHistoricalSeasonExperiment({
        execute: true,
        authorizeHistorical: true,
        successfulRequestBudget: 8,
        scope: PREMIER_LEAGUE_2022_SCOPE,
        database: SEASON_2022,
        manifestProviderSeasonId: "7704",
        fixtures: kickoffs(["2022-08-05T19:00:00.000Z", "2023-05-28T15:30:00.000Z"]),
        evidence: unavailableEvidence(),
        reportDirectory: await mkdtemp(path.join(tmpdir(), "historical-report-")),
        experimentDirectory: await mkdtemp(path.join(tmpdir(), "historical-experiment-")),
        protectedExperimentDirectory: await mkdtemp(path.join(tmpdir(), "protected-max-time-")),
        observedResponseBytes: 0,
        observedResponseFiles: 0,
        illustrativePlayersPerSeason: 502,
        transport: {
          enforcesHttpBudget: true,
          mode: "allow-list",
          budget: {
            successfulRequestCap: 8,
            maxAttemptsPerRequest: 2,
            httpRequestCap: 16,
            refreshCompletedPages: false,
            allowedRequests: [],
          },
          attemptsUsed: () => 0,
          successfulSnapshots: () => 0,
          async leaguePlayers() {
            throw new Error("An over-budget historical request was sent.");
          },
        },
      }),
    ).rejects.toThrow(/2 successful requests/);
  });
});

function samplePlan(overrides: Partial<Parameters<typeof buildHistoricalSeasonPlan>[0]> = {}) {
  return buildHistoricalSeasonPlan({
    database: SEASON_2022,
    manifestProviderSeasonId: "7704",
    fixtures: kickoffs(["2022-08-05T19:00:00.000Z", "2022-12-01T00:00:00.000Z", "2023-05-28T15:30:00.000Z"]),
    inventory: emptyInventory("/tmp/historical"),
    evidence: unavailableEvidence(),
    reportDirectory: "/tmp/reports",
    experimentDirectory: "/tmp/max-time-2022-2023",
    protectedExperimentDirectory: "/tmp/max-time",
    observedResponseBytes: 2_280_323,
    observedResponseFiles: 6,
    illustrativePlayersPerSeason: 502,
    ...overrides,
  });
}

function unavailableEvidence(): MatchLevelEvidence {
  return classifyMatchLevelEvidence({
    playerMatchRows: 0,
    lineupRows: 0,
    minutesRows: 0,
    goalRows: 0,
    assistRows: 0,
    substitutionRows: 0,
    datedMemberships: 0,
    rawMatchPayloads: 380,
    rawMatchPayloadsWithPlayerFields: 0,
    playerSeasonRows: 0,
  });
}

function emptyInventory(directory: string): ExperimentInventory {
  return { directory, files: [], pages: [], problems: [] };
}

function inventoryWith(page: StoredExperimentPage): ExperimentInventory {
  return { directory: "/tmp/historical", files: [], pages: [page], problems: [] };
}

function storedPage(seasonId: string, label: "A" | "B", maxTimeParameter: string, requestedCutoff: string): StoredExperimentPage {
  return {
    path: "/tmp/historical/page.json",
    fileName: "page.json",
    label,
    page: 1,
    seasonId,
    requestedCutoff,
    maxTimeParameter,
    checksum: "a".repeat(64),
    fetchedAt: "2026-11-10T00:00:00.000Z",
    requestParameters: { season_id: seasonId, page: 1, include: "stats", max_time: maxTimeParameter },
    pagination: { currentPage: 1, maxPage: 1, resultsPerPage: 200, totalResults: 1, returnedCount: 1, requestedPage: 1 },
    payload: {},
  };
}

function kickoffs(values: string[]): SeasonFixture[] {
  return values.map((kickoffTime) => ({ kickoffTime, status: "FINISHED", providerMatchId: null }));
}
