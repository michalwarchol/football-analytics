import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FootyStatsClient } from "../src/ingestion/footystats/client.js";
import { parsePlayerIngestionConfig } from "../src/ingestion/players/config.js";
import { sha256 } from "../src/ingestion/players/normalize.js";
import {
  createBudgetedExperimentFetch,
  createBudgetedLeaguePlayersFetch,
  ExperimentBudgetError,
  MAX_TIME_EXPERIMENT_BUDGET,
  stockClientEnforcesHttpBudget,
} from "../src/ingestion/players/max-time-experiment/budget.js";
import { compareMaxTimeSnapshots } from "../src/ingestion/players/max-time-experiment/compare.js";
import { CUTOFF_A, CUTOFF_B, maxTimeQueryValue, maxTimeSeconds } from "../src/ingestion/players/max-time-experiment/format.js";
import { planHistoricalPages } from "../src/ingestion/players/max-time-experiment/pagination-plan.js";
import { loadExperimentInventory } from "../src/ingestion/players/max-time-experiment/inventory.js";
import { buildStoredCurrentSnapshot, snapshotFromLeaguePlayersPage, snapshotFromLeaguePlayersPages } from "../src/ingestion/players/max-time-experiment/parse.js";
import { assignResearchTrust } from "../src/ingestion/players/max-time-experiment/trust.js";
import { classifyPlayerProvenance } from "../src/ingestion/players/provenance.js";
import { preserveExperimentResponse } from "../src/ingestion/players/max-time-experiment/preserve.js";
import { selectCurrentRows } from "../src/ingestion/players/max-time-experiment/read-current.js";
import { buildExperimentPlan, reportPhaseProblems } from "../src/ingestion/players/max-time-experiment/report.js";
import { runMaxTimeExperiment } from "../src/ingestion/players/max-time-experiment/run.js";
import type { ExperimentSnapshot, MaxTimeExperimentReadModel } from "../src/ingestion/players/max-time-experiment/types.js";

const SEASON = {
  competitionName: "Premier League" as const,
  country: "England" as const,
  seasonName: "2026/2027" as const,
  providerSeasonId: "season-99",
  internalSeasonId: "internal-season",
};

describe("max_time experiment", () => {
  it("encodes the documented UNIX second and rejects millisecond and non-UTC values", () => {
    expect(maxTimeQueryValue(CUTOFF_A)).toBe("1790812800");
    expect(maxTimeQueryValue(CUTOFF_B)).toBe("1793491200");
    expect(maxTimeSeconds(CUTOFF_A)).toBe(1_790_812_800);
    expect(() => maxTimeSeconds("2026-10-01T00:00:00+01:00")).toThrow(/UTC/);
    expect(() => maxTimeSeconds("2026-10-01")).toThrow(/UTC/);
    expect(() => maxTimeSeconds("1790812800000")).toThrow(/UTC/);
  });

  it("keeps the importer's historical snapshots switched off", () => {
    expect(() => parsePlayerIngestionConfig({ provider: "footystats", historicalSnapshots: true })).toThrow(/max_time/);
  });

  it("refuses the stock client and any budget above two snapshots before a request", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return json({ success: true, pager: { current_page: 1, max_page: 1 }, data: [] });
    };
    expect(stockClientEnforcesHttpBudget()).toBe(false);
    await expect(
      runMaxTimeExperiment({
        execute: true,
        reader: reader(),
        reportDirectory: await tempDir(),
        experimentDirectory: await tempDir(),
        transport: { enforcesHttpBudget: false },
      }),
    ).rejects.toBeInstanceOf(ExperimentBudgetError);
    expect(() =>
      createBudgetedLeaguePlayersFetch({
        apiKey: "test-key",
        budget: { ...MAX_TIME_EXPERIMENT_BUDGET, httpRequestCap: 6 },
        fetchImpl,
        sleepImpl: async () => undefined,
        minIntervalMs: 0,
      }),
    ).toThrow(/budget/);
    expect(calls).toBe(0);
    const stock = new FootyStatsClient({ apiKey: "test-key", fetchImpl, minIntervalMs: 0 });
    expect("enforcesHttpBudget" in stock).toBe(false);
  });

  it("counts retries inside the HTTP cap and does not send a third snapshot or another page", async () => {
    let calls = 0;
    const transport = createBudgetedLeaguePlayersFetch({
      apiKey: "test-key",
      fetchImpl: async () => {
        calls += 1;
        return json({ success: false }, 503);
      },
      sleepImpl: async () => undefined,
      minIntervalMs: 0,
    });
    await expect(transport.leaguePlayers(request(CUTOFF_A))).rejects.toThrow(/503/);
    await expect(transport.leaguePlayers(request(CUTOFF_B))).rejects.toThrow(/503/);
    expect(calls).toBe(4);
    expect(transport.successfulSnapshots()).toBe(0);
    await expect(transport.leaguePlayers(request(CUTOFF_A))).rejects.toThrow(/cap/);
    await expect(transport.leaguePlayers({ ...request(CUTOFF_A), page: 2 })).rejects.toThrow(/page 1/);
    expect(calls).toBe(4);
  });

  it("stops after two successful page-1 responses", async () => {
    const urls: string[] = [];
    let calls = 0;
    const transport = createBudgetedLeaguePlayersFetch({
      apiKey: "super-secret-key",
      fetchImpl: async (input) => {
        calls += 1;
        urls.push(String(input));
        return json(providerPage([row("10", { goals_overall: 1 })]));
      },
      sleepImpl: async () => undefined,
      minIntervalMs: 0,
    });
    await transport.leaguePlayers(request(CUTOFF_A));
    await transport.leaguePlayers(request(CUTOFF_B));
    await expect(transport.leaguePlayers(request(CUTOFF_A))).rejects.toThrow(/Successful snapshot cap/);
    expect(calls).toBe(2);
    expect(transport.attemptsUsed()).toBe(2);
    expect(urls[0]).toContain("max_time=1790812800");
    expect(urls[1]).toContain("max_time=1793491200");
    expect(urls.every((url) => url.includes("page=1") && url.includes("include=stats") && url.includes("season_id=season-99"))).toBe(true);
    expect(urls.every((url) => !url.includes("page=2"))).toBe(true);
  });

  it("stores the raw response without a key and does not overwrite the same checksum", async () => {
    const directory = await tempDir();
    const payload = providerPage([row("10")]);
    const record = {
      provider: "footystats" as const,
      seasonId: "season-99",
      label: "A" as const,
      requestedCutoff: CUTOFF_A,
      maxTimeParameter: "1790812800",
      maxTimeFormat: "unix_seconds" as const,
      fetchedAt: "2026-11-10T12:00:00.000Z",
      classification: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" as const,
      semantics: "UNVERIFIED" as const,
      payload,
      checksum: sha256(payload),
      requestParameters: { season_id: "season-99", page: 1 as const, include: "stats" as const, max_time: "1790812800" },
      pagination: null,
      productionTablesWritten: false as const,
    };
    const first = await preserveExperimentResponse(directory, record);
    const second = await preserveExperimentResponse(directory, record);
    expect(first.written).toBe(true);
    expect(second.written).toBe(false);
    const text = await readFile(first.path, "utf8");
    expect(text).not.toContain("super-secret-key");
    expect(text).toContain("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(text).toContain("\"productionTablesWritten\": false");
    expect(JSON.parse(text).fetchedAt).not.toBe(CUTOFF_A);
  });

  it("does not call the provider or mutate player data on a dry run", async () => {
    let calls = 0;
    const directories = { report: await tempDir(), experiment: await tempDir() };
    const result = await runMaxTimeExperiment({
      execute: false,
      reader: guardedReader(currentSnapshot([playerRecord("10")])),
      reportDirectory: directories.report,
      experimentDirectory: directories.experiment,
      transport: {
        enforcesHttpBudget: true,
        budget: MAX_TIME_EXPERIMENT_BUDGET,
        attemptsUsed: () => 0,
        successfulSnapshots: () => 0,
        async leaguePlayers() {
          calls += 1;
          throw new Error("The dry run tried to call the provider.");
        },
      },
    });
    expect(calls).toBe(0);
    expect(result.providerRequests).toBe(0);
    expect(result.httpRequests).toBe(0);
    expect(result.productionWrites).toEqual({ playerSeasonStatistics: 0, provenanceReclassifications: 0, timestampRewrites: 0 });
    expect(result.report.experimentExecuted).toBe(false);
    expect(result.report.storedCurrentObservation?.provenance).toBe("CURRENT_OBSERVATION");
    expect(result.report.storedCurrentObservation?.reclassifiedCurrentObservations).toBe(0);
    expect(result.report.comparison.publishedBeforeCutoff).toBe("UNVERIFIED");
    expect(result.report.comparison.historicalReconstructionConfidence).toBe("UNVERIFIED");
    expect(result.plan.requests.map((request) => request.parameters.max_time)).toEqual(["1790812800", "1793491200"]);
    expect(result.plan.page).toBe(1);
    expect(result.plan.budget.httpRequestCap).toBe(4);
    const names = await readdir(directories.experiment);
    expect(names).toEqual([]);
  });

  it("compares an authorized synthetic run by provider id and leaves current observations unchanged", async () => {
    const urls: string[] = [];
    const transport = createBudgetedLeaguePlayersFetch({
      apiKey: "super-secret-key",
      fetchImpl: async (input) => {
        urls.push(String(input));
        const cutoff = new URL(String(input)).searchParams.get("max_time");
        const goals = cutoff === "1790812800" ? 1 : 2;
        return json(
          providerPage(
            [row("10", { goals_overall: goals, full_name: goals === 1 ? "Alex" : "Alexander" }), row("11", { goals_overall: goals })],
            4,
          ),
        );
      },
      sleepImpl: async () => undefined,
      minIntervalMs: 0,
    });
    const directories = { report: await tempDir(), experiment: await tempDir() };
    const result = await runMaxTimeExperiment({
      execute: true,
      reader: guardedReader(currentSnapshot([playerRecord("10", { goals_overall: 3 }), playerRecord("12", { goals_overall: 1 })])),
      reportDirectory: directories.report,
      experimentDirectory: directories.experiment,
      transport,
      now: () => new Date("2026-11-10T12:00:00.000Z"),
    });
    expect(urls).toHaveLength(2);
    expect(result.providerRequests).toBe(2);
    expect(result.httpRequests).toBe(2);
    expect(result.report.comparison.matchingPlayerIds).toEqual(["10"]);
    expect(result.report.comparison.playersCompared).toBe(1);
    expect(result.report.comparison.absencesInferred).toBe(false);
    expect(result.report.comparison.statisticalChanges.some((change) => change.startsWith("10:goals:"))).toBe(true);
    expect(result.report.comparison.statisticalChanges.some((change) => change.includes("Alexander"))).toBe(false);
    expect(result.report.storedCurrentObservation?.provenance).toBe("CURRENT_OBSERVATION");
    expect(result.report.comparison.publishedBeforeCutoff).toBe("UNVERIFIED");
    expect(result.report.comparison.historicalReconstructionConfidence).not.toBe("PASS");
    expect(result.report.mlReadiness.productionFeaturesCreated).toBe(false);
    expect(result.report.mlReadiness.experimentalResponsesEligibleForTraining).toBe(false);
    const files = await readdir(directories.experiment);
    expect(files).toHaveLength(2);
    const stored = await readFile(path.join(directories.experiment, files[0] ?? ""), "utf8");
    expect(stored).not.toContain("super-secret-key");
    expect(stored).toContain("\"semantics\": \"UNVERIFIED\"");
  });

  it("fails closed when a later match, an early transfer, a decrease, or an invalid statistic is present", () => {
    const early = requested("A", CUTOFF_A, [
      row("10", { goals_overall: 4, appearances_overall: 3, last_match_timestamp: unix("2026-10-20T00:00:00.000Z"), club_team_id: 200 }),
      row("11", { goals_overall: -1, appearances_overall: 1 }),
    ]);
    const later = requested("B", CUTOFF_B, [row("10", { goals_overall: 3, appearances_overall: 3, last_match_timestamp: unix("2026-10-20T00:00:00.000Z"), club_team_id: 200 })]);
    const comparison = compareMaxTimeSnapshots({
      snapshots: [early, later],
      fixtures: [{ kickoffTime: "2026-10-15T15:00:00.000Z", status: "COMPLETED", providerMatchId: "m1" }],
      firstAppearances: [{ externalPlayerId: "10", firstKickoff: "2026-09-12T15:00:00.000Z" }],
      knownTransfers: [{ externalPlayerId: "10", toClubId: "200", transferAt: "2026-11-15T00:00:00.000Z" }],
      executed: true,
    });
    expect(status(comparison, "matches_after_requested_cutoff")).toBe("FAIL");
    expect(status(comparison, "later_match_exclusion")).toBe("FAIL");
    expect(status(comparison, "published_before_cutoff")).toBe("UNVERIFIED");
    expect(status(comparison, "unexpected_cumulative_decreases")).toBe("FAIL");
    expect(status(comparison, "transfers_before_actual_dates")).toBe("FAIL");
    expect(status(comparison, "invalid_statistics")).toBe("FAIL");
    expect(comparison.historicalReconstructionConfidence).not.toBe("PASS");
  });

  it("does not treat match exclusion as publication, and does not infer players missing from page 1", () => {
    const october = requested(
      "A",
      CUTOFF_A,
      [row("1", { appearances_overall: 2, last_match_timestamp: unix("2026-09-20T00:00:00.000Z") }), row("2", { appearances_overall: 1, last_match_timestamp: unix("2026-09-20T00:00:00.000Z") })],
      3,
    );
    const november = requested(
      "B",
      CUTOFF_B,
      [row("2", { appearances_overall: 2, last_match_timestamp: unix("2026-10-20T00:00:00.000Z") }), row("3", { appearances_overall: 1, last_match_timestamp: unix("2026-10-20T00:00:00.000Z") })],
      3,
    );
    const comparison = compareMaxTimeSnapshots({
      snapshots: [october, november],
      fixtures: [],
      firstAppearances: [
        { externalPlayerId: "1", firstKickoff: "2026-08-15T15:00:00.000Z" },
        { externalPlayerId: "2", firstKickoff: "2026-08-15T15:00:00.000Z" },
        { externalPlayerId: "3", firstKickoff: "2026-10-20T15:00:00.000Z" },
      ],
      knownTransfers: [],
      executed: true,
    });
    expect(status(comparison, "later_match_exclusion")).toBe("PASS");
    expect(status(comparison, "published_before_cutoff")).toBe("UNVERIFIED");
    expect(comparison.historicalReconstructionConfidence).not.toBe("PASS");
    expect(status(comparison, "pagination_inconsistencies")).toBe("PARTIAL");
    expect(status(comparison, "players_before_first_known_appearance")).toBe("PASS");
    expect(comparison.absencesInferred).toBe(false);
    expect(comparison.checks.find((item) => item.id === "players_before_first_known_appearance")?.examples.join(" ")).not.toContain("3");
    expect(comparison.completeSeasonCoverage).toBe(false);
  });

  it("flags a player who is already listed with appearances before the first stored kickoff", () => {
    const october = requested("A", CUTOFF_A, [row("7", { appearances_overall: 2, last_match_timestamp: unix("2026-09-01T00:00:00.000Z") })], 1);
    const comparison = compareMaxTimeSnapshots({
      snapshots: [october, completeCurrent()],
      fixtures: [],
      firstAppearances: [{ externalPlayerId: "7", firstKickoff: "2026-10-20T15:00:00.000Z" }],
      knownTransfers: [],
      executed: true,
    });
    expect(status(comparison, "players_before_first_known_appearance")).toBe("FAIL");
    expect(comparison.checks.find((item) => item.id === "players_before_first_known_appearance")?.examples[0]).toContain("7");
  });

  it("fails unchanged complete totals when a later fixture exists, and passes a real increase without a decrease", () => {
    const frozen = compareMaxTimeSnapshots({
      snapshots: [
        requested("A", CUTOFF_A, [row("10", stats(2))], 1),
        requested("B", CUTOFF_B, [row("10", stats(2))], 1),
        completeCurrent([playerRecord("10", stats(2))]),
      ],
      fixtures: [{ kickoffTime: "2026-10-15T15:00:00.000Z", status: "COMPLETED", providerMatchId: "m1" }],
      firstAppearances: [{ externalPlayerId: "10", firstKickoff: "2026-08-15T15:00:00.000Z" }],
      knownTransfers: [],
      executed: true,
    });
    expect(status(frozen, "statistics_unchanged_across_cutoffs")).toBe("FAIL");

    const moved = compareMaxTimeSnapshots({
      snapshots: [
        requested("A", CUTOFF_A, [row("10", { ...stats(2), goals_overall: 1, last_match_timestamp: unix("2026-09-20T00:00:00.000Z") })], 1),
        requested("B", CUTOFF_B, [row("10", { ...stats(3), goals_overall: 2, last_match_timestamp: unix("2026-10-20T00:00:00.000Z") })], 1),
        completeCurrent([playerRecord("10", { ...stats(4), goals_overall: 3, last_match_timestamp: unix("2026-11-05T00:00:00.000Z") })]),
      ],
      fixtures: [],
      firstAppearances: [{ externalPlayerId: "10", firstKickoff: "2026-08-15T15:00:00.000Z" }],
      knownTransfers: [{ externalPlayerId: "10", toClubId: "50", transferAt: "2026-08-01T00:00:00.000Z" }],
      executed: true,
    });
    expect(status(moved, "unexpected_cumulative_decreases")).toBe("PASS");
    expect(status(moved, "statistics_unchanged_across_cutoffs")).toBe("PASS");
    expect(status(moved, "transfers_before_actual_dates")).toBe("PASS");
    expect(moved.publishedBeforeCutoff).toBe("UNVERIFIED");
  });

  it("keeps an undated club change unverified and rejects invalid timestamps and duplicate ids", () => {
    const undated = compareMaxTimeSnapshots({
      snapshots: [
        requested("A", CUTOFF_A, [row("10", { club_team_id: 10, last_match_timestamp: unix("2026-09-01T00:00:00.000Z") })]),
        requested("B", CUTOFF_B, [row("10", { club_team_id: 20, last_match_timestamp: unix("2026-10-01T00:00:00.000Z") })]),
      ],
      fixtures: [],
      firstAppearances: [],
      knownTransfers: [],
      executed: true,
    });
    expect(status(undated, "transfers_before_actual_dates")).toBe("UNVERIFIED");
    expect(undated.checks.find((item) => item.id === "transfers_before_actual_dates")?.examples).toEqual(["10:A->B"]);
    expect(undated.checks.find((item) => item.id === "transfers_before_actual_dates")?.detail).toContain("No dated transfer");

    const invalid = requested("A", CUTOFF_A, [
      row("10", { last_match_timestamp: 1.5 }),
      row("10", { last_match_timestamp: unix("2026-09-01T00:00:00.000Z") }),
      { full_name: "No id" },
    ]);
    const absent = requested("B", CUTOFF_B, [row("12", { last_match_timestamp: 0 })]);
    const comparison = compareMaxTimeSnapshots({
      snapshots: [invalid, absent],
      fixtures: [],
      firstAppearances: [],
      knownTransfers: [],
      executed: false,
    });
    expect(status(comparison, "invalid_timestamps")).toBe("FAIL");
    expect(comparison.checks.find((item) => item.id === "invalid_timestamps")?.examples.join(" ")).not.toContain("12");
    expect(status(comparison, "player_identities")).toBe("FAIL");
  });

  it("selects the November 9 observation without rewriting an earlier row", () => {
    const selected = selectCurrentRows(
      [
        { externalPlayerId: "1", fetchedAt: "2026-11-10T01:00:00.000Z", firstObservedAt: "2026-11-10T01:00:00.000Z", marker: "later" },
        { externalPlayerId: "1", fetchedAt: "2026-11-09T01:00:00.000Z", firstObservedAt: "2026-11-09T01:00:00.000Z", marker: "kept" },
        { externalPlayerId: "2", fetchedAt: "2026-11-08T01:00:00.000Z", firstObservedAt: "2026-11-08T01:00:00.000Z", marker: "other" },
      ],
      "2026-11-09",
    );
    expect(selected.onDate).toBe(1);
    expect(selected.otherDates).toBe(1);
    expect(selected.selected.find((row) => row.externalPlayerId === "1")?.marker).toBe("kept");
  });

  it("plans the exact page-1 requests and does not let experiment modules write player rows", async () => {
    const plan = buildExperimentPlan({
      season: { status: "FOUND", season: SEASON },
      reportDirectory: "/tmp/reports",
      experimentDirectory: "/tmp/experiment",
      executed: false,
      providerRequests: 0,
      httpRequests: 0,
    });
    expect(plan.requests).toEqual([
      expect.objectContaining({
        path: "/league-players",
        parameters: { season_id: "season-99", page: 1, include: "stats", max_time: "1790812800" },
      }),
      expect.objectContaining({
        parameters: { season_id: "season-99", page: 1, include: "stats", max_time: "1793491200" },
      }),
    ]);
    expect(plan.estimatedRequestCount).toEqual({
      successfulSnapshots: 2,
      httpRequestCap: 4,
      maxAttemptsPerSnapshot: 2,
      snapshotCRequests: 0,
    });
    const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/ingestion/players/max-time-experiment");
    const files = (await readdir(directory)).filter((name) => name.endsWith(".ts"));
    const source = (await Promise.all(files.map(async (name) => readFile(path.join(directory, name), "utf8")))).join("\n");
    expect(source).not.toMatch(/\.(create|update|updateMany|delete|deleteMany|upsert)\(/);
    expect(source).not.toContain("$executeRaw");
    expect(source).not.toContain("persistLeaguePlayerPage");
    expect(source).not.toContain("provenance: \"CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION\"");
    expect(source).not.toContain("provenance: \"VERIFIED_CONTEMPORANEOUS_OBSERVATION\"");
  });

  it("reuses stored page 1 responses and discovers the four missing pages", async () => {
    const experimentDirectory = await tempDir();
    await preserveExperimentResponse(experimentDirectory, preserved("A", CUTOFF_A, providerPage([row("10")], 3)));
    await preserveExperimentResponse(experimentDirectory, preserved("B", CUTOFF_B, providerPage([row("10", { goals_overall: 2 })], 3)));
    const before = await readdir(experimentDirectory);
    let calls = 0;
    const result = await runMaxTimeExperiment({
      execute: false,
      reader: guardedReader(currentSnapshot([playerRecord("10", { goals_overall: 3 })])),
      reportDirectory: await tempDir(),
      experimentDirectory,
      transport: {
        enforcesHttpBudget: true,
        budget: MAX_TIME_EXPERIMENT_BUDGET,
        attemptsUsed: () => 0,
        successfulSnapshots: () => 0,
        async leaguePlayers() {
          calls += 1;
          throw new Error("The dry run tried to call the provider.");
        },
      },
    });
    expect(calls).toBe(0);
    expect(result.providerRequests).toBe(0);
    expect(result.plan.requests).toEqual([]);
    expect(result.plan.pagination.missingPages.map((page) => `${page.label}:${page.page}`)).toEqual(["A:2", "A:3", "B:2", "B:3"]);
    expect(result.plan.pagination.newSuccessfulRequestsRequired).toBe(4);
    expect(result.plan.pagination.maxHttpAttemptsIncludingRetries).toBe(8);
    expect(result.plan.pagination.applicableBudget).toMatchObject({ successfulRequestCap: 4, httpRequestCap: 8, configured: false, refreshCompletedPages: false });
    expect(result.plan.pagination.availableResponses).toHaveLength(2);
    expect(result.plan.audit.checksumFailures).toBe(0);
    expect(result.report.comparison.matchingPlayerIds).toEqual(["10"]);
    expect(result.productionWrites.playerSeasonStatistics).toBe(0);
    expect(await readdir(experimentDirectory)).toEqual(before);
    const repeated = await runMaxTimeExperiment({
      execute: true,
      reader: guardedReader(currentSnapshot([playerRecord("10")])),
      reportDirectory: await tempDir(),
      experimentDirectory,
      transport: {
        enforcesHttpBudget: true,
        budget: MAX_TIME_EXPERIMENT_BUDGET,
        attemptsUsed: () => 0,
        successfulSnapshots: () => 0,
        async leaguePlayers() {
          calls += 1;
          throw new Error("Stored page 1 was requested again.");
        },
      },
    });
    expect(calls).toBe(0);
    expect(repeated.providerRequests).toBe(0);
    expect(repeated.report.storedCurrentObservation?.provenance).toBe("CURRENT_OBSERVATION");
    expect(repeated.report.trust.assignments.find((item) => item.label === "A")?.persistedProvenance).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(repeated.report.trust.assignments.find((item) => item.label === "A")?.researchLabel).not.toBe("VERIFIED_CONTEMPORANEOUS_OBSERVATION");
    expect(repeated.report.trust.publicationTimestampsFabricated).toBe(false);
  });

  it("refuses a completion run above the budget and fetches only the missing allow-list", async () => {
    const experimentDirectory = await tempDir();
    await preserveExperimentResponse(experimentDirectory, preserved("A", CUTOFF_A, providerPage([row("1")], 3)));
    await preserveExperimentResponse(experimentDirectory, preserved("B", CUTOFF_B, providerPage([row("1")], 3)));
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return json(providerPage([row("2")], 3));
    };
    await expect(
      runMaxTimeExperiment({
        execute: true,
        completePages: true,
        successfulRequestBudget: 3,
        reader: reader(),
        reportDirectory: await tempDir(),
        experimentDirectory,
        transport: createBudgetedExperimentFetch({
          apiKey: "test-key",
          budget: completionBudget(3),
          fetchImpl,
          sleepImpl: async () => undefined,
          minIntervalMs: 0,
        }),
      }),
    ).rejects.toBeInstanceOf(ExperimentBudgetError);
    expect(calls).toBe(0);

    const urls: string[] = [];
    const allowed = await loadExperimentInventory(experimentDirectory);
    const plan = planHistoricalPages({ inventory: allowed, seasonId: "season-99" });
    const transport = createBudgetedExperimentFetch({
      apiKey: "test-key",
      budget: {
        successfulRequestCap: 4,
        maxAttemptsPerRequest: 2,
        httpRequestCap: 8,
        refreshCompletedPages: false,
        allowedRequests: plan.missingPages.map((page) => ({ seasonId: page.seasonId, page: page.page, maxTime: page.maxTime })),
      },
      fetchImpl: async (input) => {
        urls.push(String(input));
        const url = new URL(String(input));
        return json(providerBody(Number(url.searchParams.get("page"))));
      },
      sleepImpl: async () => undefined,
      minIntervalMs: 0,
    });
    const completed = await runMaxTimeExperiment({
      execute: true,
      completePages: true,
      successfulRequestBudget: 4,
      reader: reader(),
      reportDirectory: await tempDir(),
      experimentDirectory,
      transport,
    });
    expect(urls).toHaveLength(4);
    expect(urls.some((url) => url.includes("page=1"))).toBe(false);
    expect(urls.filter((url) => url.includes("max_time=1790812800")).map((url) => new URL(url).searchParams.get("page")).sort()).toEqual(["2", "3"]);
    expect(urls.filter((url) => url.includes("max_time=1793491200")).map((url) => new URL(url).searchParams.get("page")).sort()).toEqual(["2", "3"]);
    expect(completed.providerRequests).toBe(4);
    expect(completed.httpRequests).toBe(4);
    await expect(transport.leaguePlayers({ seasonId: "other-season", page: 2, maxTime: 1790812800, includeStats: true })).rejects.toThrow(/allow-list/);
    expect(urls).toHaveLength(4);
    const names = await readdir(experimentDirectory);
    expect(names.filter((name) => name.includes("page1-"))).toHaveLength(2);
    expect(names).toHaveLength(6);
  });

  it("matches provider ids when page order changes and counts a complete population", () => {
    const forward = snapshotFromLeaguePlayersPages({
      label: "A",
      requestedCutoff: CUTOFF_A,
      maxTimeParameter: maxTimeQueryValue(CUTOFF_A),
      fetchedAt: "2026-11-10T12:00:00.000Z",
      firstObservedAt: "2026-11-10T12:00:00.000Z",
      pages: [
        { requestedPage: 1, page: paged([row("2", { full_name: "Second" }), row("1", { full_name: "First" })], 1, 2, 3) },
        { requestedPage: 2, page: paged([row("3", { full_name: "Third" })], 2, 2, 3) },
      ],
    });
    const reversed = snapshotFromLeaguePlayersPages({
      label: "B",
      requestedCutoff: CUTOFF_B,
      maxTimeParameter: maxTimeQueryValue(CUTOFF_B),
      fetchedAt: "2026-11-10T12:00:00.000Z",
      firstObservedAt: "2026-11-10T12:00:00.000Z",
      pages: [
        { requestedPage: 2, page: paged([row("3", { full_name: "Renamed", goals_overall: 2 })], 2, 2, 3) },
        { requestedPage: 1, page: paged([row("1", { full_name: "Also renamed" }), row("2")], 1, 2, 3) },
      ],
    });
    expect(forward.coverage).toBe("COMPLETE");
    expect(forward.players.map((player) => player.externalPlayerId)).toEqual(["1", "2", "3"]);
    const comparison = compareMaxTimeSnapshots({
      snapshots: [forward, reversed, completeCurrent([playerRecord("1"), playerRecord("2"), playerRecord("3", { goals_overall: 4 })])],
      fixtures: [],
      firstAppearances: [],
      knownTransfers: [],
      executed: true,
    });
    expect(comparison.matchingPlayerIds).toEqual(["1", "2", "3"]);
    expect(comparison.completeSeasonCoverage).toBe(true);
    expect(comparison.statisticalChanges.some((change) => change.includes("Renamed") || change.includes("Third"))).toBe(false);
    expect(comparison.statisticalSummary.playersCompared).toBe(3);
    expect(status(comparison, "player_identities")).toBe("PASS");
  });

  it("separates player counts from field changes and reports truncated examples", () => {
    const earlyRecords = Array.from({ length: 60 }, (_, index) => row(String(index + 1), stats(1)));
    const laterRecords = Array.from({ length: 60 }, (_, index) =>
      index === 0 ? row("1", { ...stats(1), goals_overall: null }) : row(String(index + 1), stats(2)),
    );
    const comparison = compareMaxTimeSnapshots({
      snapshots: [requested("A", CUTOFF_A, earlyRecords, 1), requested("B", CUTOFF_B, laterRecords, 1)],
      fixtures: [],
      firstAppearances: [],
      knownTransfers: [],
      executed: true,
    });
    expect(comparison.statisticalSummary.playersCompared).toBe(60);
    expect(comparison.statisticalSummary.playersWithChangedStatistics).toBe(59);
    expect(comparison.statisticalSummary.playersWithUnchangedStatistics).toBe(0);
    expect(comparison.statisticalSummary.playersExcludedForMissingValues).toBe(1);
    expect(comparison.statisticalSummary.totalFieldChanges).toBe(295);
    expect(comparison.statisticalSummary.changesByField.goals).toBe(59);
    expect(comparison.statisticalSummary.playersWithChangedStatistics).not.toBe(comparison.statisticalSummary.totalFieldChanges);
    expect(comparison.statisticalSummary.examplesReturned).toBe(50);
    expect(comparison.statisticalSummary.examplesTruncated).toBe(true);
    expect(comparison.statisticalChanges).toHaveLength(50);
  });

  it("keeps match-history checks unverified without player rows and fails a future match that explains the total", () => {
    const october = requested("A", CUTOFF_A, [row("10", { ...stats(1), goals_overall: 2, club_team_id: 50, appearances_overall: 2 })], 1);
    const missing = compareMaxTimeSnapshots({
      snapshots: [october],
      fixtures: [{ kickoffTime: "2026-09-01T15:00:00.000Z", status: "FINISHED", providerMatchId: "m1" }],
      firstAppearances: [],
      knownTransfers: [],
      executed: true,
    });
    expect(status(missing, "future_match_inclusion")).toBe("UNVERIFIED");
    expect(status(missing, "independent_total_verification")).toBe("UNVERIFIED");
    expect(status(missing, "appearance_chronology_plausible")).toBe("UNVERIFIED");
    expect(status(missing, "team_membership_dated_evidence")).toBe("UNVERIFIED");

    const contradicted = compareMaxTimeSnapshots({
      snapshots: [october],
      fixtures: [
        { kickoffTime: "2026-09-01T15:00:00.000Z", status: "FINISHED", providerMatchId: "m1", homeTeamExternalId: "50", awayTeamExternalId: "60" },
      ],
      firstAppearances: [{ externalPlayerId: "10", firstKickoff: "2026-08-01T15:00:00.000Z" }],
      knownTransfers: [],
      matchParticipation: [
        evidence("10", "2026-09-01T15:00:00.000Z", { goals: 1, minutesPlayed: 90 }),
        evidence("10", "2026-10-20T15:00:00.000Z", { goals: 1, minutesPlayed: 90 }),
      ],
      datedMemberships: [{ externalPlayerId: "10", externalTeamId: "50", membershipKind: "CONTRACT", validFrom: "2026-11-15T00:00:00.000Z", validTo: null, boundariesKnown: true }],
      executed: true,
    });
    expect(status(contradicted, "future_match_inclusion")).toBe("FAIL");
    expect(status(contradicted, "appearance_chronology_plausible")).toBe("FAIL");
    expect(status(contradicted, "team_membership_dated_evidence")).toBe("FAIL");
    expect(contradicted.historicalReconstructionConfidence).not.toBe("PASS");
  });

  it("can propose a chronological research label without storing it or calling the snapshot contemporaneous", () => {
    const player = row("10", {
      ...stats(1),
      goals_overall: 1,
      club_team_id: 50,
      last_match_timestamp: unix("2026-09-20T00:00:00.000Z"),
    });
    const snapshot = requested("A", CUTOFF_A, [player], 1);
    const verified = assignResearchTrust({
      snapshots: [snapshot],
      checks: [
        ready("unexpected_cumulative_decreases"),
        ready("players_before_first_known_appearance"),
        ready("transfers_before_actual_dates"),
        ready("matches_after_requested_cutoff"),
        ready("appearance_chronology_plausible"),
        ready("future_match_inclusion"),
        ready("team_membership_dated_evidence"),
      ],
      completeSeasonCoverage: true,
      publishedBeforeCutoff: "UNVERIFIED",
    });
    expect(verified.assignments[0]?.researchLabel).toBe("CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION");
    expect(verified.assignments[0]?.persistedProvenance).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(verified.assignments[0]?.contemporaneous).toBe(false);
    expect(verified.publicationTimestampsFabricated).toBe(false);
    expect(verified.eligibleForTraining).toBe(false);
    expect(classifyPlayerProvenance({ maxTime: new Date(CUTOFF_A), currentSeason: true, publishedAt: null })).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(snapshot.publishedAt).toBeNull();
  });

  it("reports zero missing pages after completion and does not request the stored pages again", async () => {
    const experimentDirectory = await tempDir();
    await preserveExperimentResponse(experimentDirectory, preserved("A", CUTOFF_A, providerPage([row("1")], 3)));
    await preserveExperimentResponse(experimentDirectory, preserved("B", CUTOFF_B, providerPage([row("1")], 3)));
    const urls: string[] = [];
    const completed = await runMaxTimeExperiment({
      execute: true,
      completePages: true,
      successfulRequestBudget: 4,
      reader: reader(),
      reportDirectory: await tempDir(),
      experimentDirectory,
      transport: createBudgetedExperimentFetch({
        apiKey: "test-key",
        budget: {
          successfulRequestCap: 4,
          maxAttemptsPerRequest: 2,
          httpRequestCap: 8,
          refreshCompletedPages: false,
          allowedRequests: [
            { seasonId: "season-99", page: 2, maxTime: 1_790_812_800 },
            { seasonId: "season-99", page: 3, maxTime: 1_790_812_800 },
            { seasonId: "season-99", page: 2, maxTime: 1_793_491_200 },
            { seasonId: "season-99", page: 3, maxTime: 1_793_491_200 },
          ],
        },
        fetchImpl: async (input) => {
          urls.push(String(input));
          const url = new URL(String(input));
          return json(providerBody(Number(url.searchParams.get("page"))));
        },
        sleepImpl: async () => undefined,
        minIntervalMs: 0,
      }),
    });
    expect(completed.report.phases.preExecutionPlan.missingPages.map((page) => `${page.label}:${page.page}`)).toEqual(["A:2", "A:3", "B:2", "B:3"]);
    expect(completed.report.phases.postExecutionState.missingPages).toEqual([]);
    expect(completed.report.phases.executionSummary.pagesRequested).toHaveLength(4);
    expect(completed.report.phases.executionSummary.refreshCompletedPages).toBe(false);
    expect(completed.plan.pagination.missingPages).toEqual([]);
    expect(completed.plan.commands.authorizedCompletion).toContain("requests 0 pages");
    expect(reportPhaseProblems(completed.report.phases)).toEqual([]);
    expect(urls).toHaveLength(4);

    let repeatedCalls = 0;
    const repeated = await runMaxTimeExperiment({
      execute: true,
      completePages: true,
      successfulRequestBudget: 0,
      reader: reader(),
      reportDirectory: await tempDir(),
      experimentDirectory,
      transport: {
        enforcesHttpBudget: true,
        mode: "allow-list" as const,
        budget: {
          successfulRequestCap: 0,
          maxAttemptsPerRequest: 2 as const,
          httpRequestCap: 0,
          refreshCompletedPages: false as const,
          allowedRequests: [],
        },
        attemptsUsed: () => 0,
        successfulSnapshots: () => 0,
        async leaguePlayers() {
          repeatedCalls += 1;
          throw new Error("A completed page was requested again.");
        },
      },
    });
    expect(repeatedCalls).toBe(0);
    expect(repeated.providerRequests).toBe(0);
    expect(repeated.report.phases.preExecutionPlan.missingPages).toEqual([]);
    expect(repeated.report.phases.postExecutionState.missingPages).toEqual([]);
    expect(repeated.report.phases.executionSummary.pagesRequested).toEqual([]);
  });
});

function request(cutoff: string): { seasonId: string; page: number; maxTime: number; includeStats: boolean } {
  return { seasonId: "season-99", page: 1, maxTime: maxTimeSeconds(cutoff), includeStats: true };
}

function status(comparison: ReturnType<typeof compareMaxTimeSnapshots>, id: string): string {
  return comparison.checks.find((item) => item.id === id)?.status ?? "MISSING";
}

function requested(label: "A" | "B", cutoff: string, records: unknown[], maxPage = 2): ExperimentSnapshot {
  return snapshotFromLeaguePlayersPage({
    label,
    requestedCutoff: cutoff,
    maxTimeParameter: maxTimeQueryValue(cutoff),
    fetchedAt: "2026-11-10T12:00:00.000Z",
    page: providerPage(records, maxPage),
  });
}

function completeCurrent(records: unknown[] = [playerRecord("10")]): ExperimentSnapshot {
  const parsed = requested("A", CUTOFF_A, records, 1);
  return buildStoredCurrentSnapshot({
    players: parsed.players,
    missingPlayerIds: parsed.missingPlayerIds,
    duplicatePlayerIds: parsed.duplicatePlayerIds,
    identityMismatches: parsed.identityMismatches,
    fetchedAt: "2026-11-09T18:00:00.000Z",
    firstObservedAt: "2026-11-09T18:00:00.000Z",
    publishedAt: null,
    pagesCompleted: 1,
    pagesExpected: 1,
    checkpointComplete: true,
  });
}

function currentSnapshot(records: unknown[]): ExperimentSnapshot {
  const parsed = requested("A", CUTOFF_A, records, 3);
  return buildStoredCurrentSnapshot({
    players: parsed.players,
    missingPlayerIds: 0,
    duplicatePlayerIds: [],
    identityMismatches: [],
    fetchedAt: "2026-11-09T18:00:00.000Z",
    firstObservedAt: "2026-11-09T18:00:00.000Z",
    publishedAt: null,
    pagesCompleted: 3,
    pagesExpected: 3,
    checkpointComplete: true,
  });
}

function providerPage(records: unknown[], maxPage = 1): { success: true; pager: { current_page: number; max_page: number; results_per_page: number; total_results: number }; data: unknown[] } {
  return {
    success: true,
    pager: { current_page: 1, max_page: maxPage, results_per_page: 200, total_results: maxPage === 1 ? records.length : records.length * maxPage },
    data: records,
  };
}

function row(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: Number(id),
    full_name: `Player ${id}`,
    club_team_id: 50,
    club_team_2_id: -1,
    appearances_overall: 1,
    minutes_played_overall: 90,
    goals_overall: 0,
    assists_overall: 0,
    yellow_cards_overall: 0,
    red_cards_overall: 0,
    last_match_timestamp: unix("2026-09-20T00:00:00.000Z"),
    ...extra,
  };
}

function playerRecord(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return row(id, extra);
}

function stats(appearances: number): Record<string, unknown> {
  return {
    appearances_overall: appearances,
    minutes_played_overall: appearances * 90,
    minutes_played_home: appearances * 45,
    minutes_played_away: appearances * 45,
    goals_overall: appearances,
    assists_overall: 0,
    yellow_cards_overall: 0,
    red_cards_overall: 0,
    clean_sheets_overall: 0,
    conceded_overall: 0,
    last_match_timestamp: unix("2026-09-20T00:00:00.000Z"),
  };
}

function unix(iso: string): number {
  return Date.parse(iso) / 1000;
}

function guardedReader(current: ExperimentSnapshot): MaxTimeExperimentReadModel {
  const model: MaxTimeExperimentReadModel = {
    async premierLeagueSeason() {
      return { status: "FOUND", season: SEASON };
    },
    async currentObservation() {
      return {
        snapshot: current,
        collectionDate: "2026-11-09",
        playersOnCollectionDate: current.players.length,
        playersFromOtherObservationDates: 0,
        otherProvenanceRowsLeftUntouched: 2,
        reclassifiedCurrentObservations: 0,
        timestampRewrites: 0,
      };
    },
    async fixtures() {
      return [];
    },
    async firstAppearances() {
      return [];
    },
    async matchParticipation() {
      return [];
    },
    async datedMemberships() {
      return [];
    },
  };
  return new Proxy(model, {
    get(target, property) {
      if (property in target) {
        return target[property as keyof MaxTimeExperimentReadModel];
      }
      throw new Error(`The experiment tried to access ${String(property)}.`);
    },
  });
}

function reader(): MaxTimeExperimentReadModel {
  return guardedReader(currentSnapshot([]));
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "max-time-"));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function preserved(label: "A" | "B", cutoff: string, payload: unknown) {
  return {
    provider: "footystats" as const,
    seasonId: "season-99",
    label,
    requestedCutoff: cutoff,
    maxTimeParameter: maxTimeQueryValue(cutoff),
    maxTimeFormat: "unix_seconds" as const,
    fetchedAt: "2026-11-10T12:00:00.000Z",
    classification: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" as const,
    semantics: "UNVERIFIED" as const,
    payload,
    checksum: sha256(payload),
    requestParameters: {
      season_id: "season-99",
      page: 1,
      include: "stats" as const,
      max_time: maxTimeQueryValue(cutoff),
    },
    pagination: null,
    productionTablesWritten: false as const,
  };
}

function completionBudget(cap: number) {
  return {
    successfulRequestCap: cap,
    maxAttemptsPerRequest: 2 as const,
    httpRequestCap: cap * 2,
    refreshCompletedPages: false as const,
    allowedRequests: [],
  };
}

function providerBody(page: number): { success: true; pager: { current_page: number; max_page: number; results_per_page: number; total_results: number }; data: unknown[] } {
  return {
    success: true,
    pager: { current_page: page, max_page: 3, results_per_page: 200, total_results: 500 },
    data: [row(String(page + 10))],
  };
}

function paged(records: unknown[], current: number, maxPage: number, total: number) {
  return {
    success: true as const,
    pager: { current_page: current, max_page: maxPage, results_per_page: 200, total_results: total },
    data: records,
  };
}

function evidence(id: string, kickoffTime: string, extra: { goals?: number; minutesPlayed?: number }) {
  return {
    externalPlayerId: id,
    kickoffTime,
    teamExternalId: "50",
    minutesPlayed: extra.minutesPlayed ?? 90,
    goals: extra.goals ?? 0,
    assists: 0,
    yellowCards: 0,
    redCards: 0,
  };
}

function ready(id: string) {
  return { id, status: "PASS" as const, count: 0, examples: [], detail: "ready" };
}
