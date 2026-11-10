import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createBudgetedExperimentFetch } from "../src/ingestion/players/max-time-experiment/budget.js";
import { CUTOFF_A, CUTOFF_B, maxTimeQueryValue, maxTimeSeconds } from "../src/ingestion/players/max-time-experiment/format.js";
import { classifyMatchLevelEvidence } from "../src/ingestion/players/max-time-experiment/historical-evidence.js";
import { buildHistoricalSeasonPlan } from "../src/ingestion/players/max-time-experiment/historical-plan.js";
import { runHistoricalSeasonExperiment } from "../src/ingestion/players/max-time-experiment/historical-run.js";
import { loadExperimentInventory } from "../src/ingestion/players/max-time-experiment/inventory.js";
import { preserveExperimentResponse } from "../src/ingestion/players/max-time-experiment/preserve.js";
import { sha256 } from "../src/ingestion/players/normalize.js";
import { PREMIER_LEAGUE_2022_SCOPE } from "../src/ingestion/players/max-time-experiment/scope.js";
import type { SeasonFixture, SeasonResolution } from "../src/ingestion/players/max-time-experiment/types.js";

const CUTOFF_2022_A = "2022-10-01T00:00:00.000Z";
const CUTOFF_2022_B = "2023-03-01T00:00:00.000Z";
const MAX_TIME_A = "1664582400";
const MAX_TIME_B = "1677628800";
const EXPECTATIONS_2022 = { cutoffA: CUTOFF_2022_A, cutoffB: CUTOFF_2022_B };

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

describe("historical snapshot validation", () => {
  it("encodes the 2022/2023 cutoffs as UNIX seconds and rejects milliseconds", () => {
    expect(maxTimeQueryValue(CUTOFF_2022_A)).toBe(MAX_TIME_A);
    expect(maxTimeQueryValue(CUTOFF_2022_B)).toBe(MAX_TIME_B);
    expect(maxTimeSeconds(CUTOFF_2022_A)).toBe(1_664_582_400);
    expect(String(maxTimeSeconds(CUTOFF_2022_A))).toBe(MAX_TIME_A);
    expect(MAX_TIME_A).not.toBe(String(1_664_582_400_000));
    expect(() => maxTimeQueryValue("2022-10-01T00:00:00.001Z")).toThrow(/whole UTC second/);
    expect(() => maxTimeQueryValue("1664582400000")).toThrow(/UTC instant/);
    expect(maxTimeQueryValue(CUTOFF_A)).toBe("1790812800");
    expect(maxTimeQueryValue(CUTOFF_B)).toBe("1793491200");
  });

  it("builds the league-players query from the historical season, page, include, and max_time", async () => {
    const urls: string[] = [];
    const transport = createBudgetedExperimentFetch({
      apiKey: "test-key",
      budget: {
        successfulRequestCap: 2,
        maxAttemptsPerRequest: 2,
        httpRequestCap: 4,
        refreshCompletedPages: false,
        allowedRequests: [
          { seasonId: "7704", page: 1, maxTime: Number(MAX_TIME_A) },
          { seasonId: "7704", page: 1, maxTime: Number(MAX_TIME_B) },
        ],
      },
      fetchImpl: async (input) => {
        urls.push(String(input));
        return json(providerBody(Number(new URL(String(input)).searchParams.get("max_time"))));
      },
      sleepImpl: async () => undefined,
      minIntervalMs: 0,
    });
    await transport.leaguePlayers({ seasonId: "7704", page: 1, maxTime: Number(MAX_TIME_A), includeStats: true });
    await transport.leaguePlayers({ seasonId: "7704", page: 1, maxTime: Number(MAX_TIME_B), includeStats: true });
    expect(urls).toHaveLength(2);
    const parsed = urls.map((url) => new URL(url));
    expect(parsed.map((url) => url.pathname)).toEqual(["/league-players", "/league-players"]);
    expect(parsed.map((url) => url.searchParams.get("season_id"))).toEqual(["7704", "7704"]);
    expect(parsed.map((url) => url.searchParams.get("page"))).toEqual(["1", "1"]);
    expect(parsed.map((url) => url.searchParams.get("include"))).toEqual(["stats", "stats"]);
    expect(parsed.map((url) => url.searchParams.get("max_time"))).toEqual([MAX_TIME_A, MAX_TIME_B]);
    expect(transport.attemptsUsed()).toBe(2);
    await expect(transport.leaguePlayers({ seasonId: "17146", page: 1, maxTime: Number(MAX_TIME_A), includeStats: true })).rejects.toThrow(/allow-list/);
    expect(transport.attemptsUsed()).toBe(2);
  });

  it("accepts a historical file only under its own cutoffs and keeps filename agreement separate", async () => {
    const directory = await tempDir();
    await preserveExperimentResponse(directory, preserved("A", CUTOFF_2022_A, "7704", providerBody(Number(MAX_TIME_A))));
    await preserveExperimentResponse(directory, preserved("B", CUTOFF_2022_B, "7704", providerBody(Number(MAX_TIME_B))));
    const historical = await loadExperimentInventory(directory, EXPECTATIONS_2022);
    expect(historical.problems).toEqual([]);
    expect(historical.pages.map((page) => `${page.label}:${page.seasonId}:${page.maxTimeParameter}:${page.requestParameters.max_time}:${page.requestParameters.include}`)).toEqual([
      `A:7704:${MAX_TIME_A}:${MAX_TIME_A}:stats`,
      `B:7704:${MAX_TIME_B}:${MAX_TIME_B}:stats`,
    ]);
    expect(historical.pages.every((page) => page.fileName.endsWith(`-${page.checksum}.json`) && page.checksum === sha256(page.payload))).toBe(true);

    const asCurrentSeason = await loadExperimentInventory(directory);
    expect(asCurrentSeason.pages).toEqual([]);
    expect(asCurrentSeason.problems.join("\n")).toContain("The cutoff or max_time parameter does not match the planned experiment.");
    expect(asCurrentSeason.problems.join("\n")).not.toContain("The stored request parameters do not match the file name.");
    expect(asCurrentSeason.files.every((file) => file.checksumValid)).toBe(true);
  });

  it("rejects a numeric max_time, a millisecond parameter, a filename mismatch, and a bad checksum", async () => {
    const directory = await tempDir();
    const payload = providerBody(Number(MAX_TIME_A));
    const saved = await preserveExperimentResponse(directory, preserved("A", CUTOFF_2022_A, "7704", payload));
    const original = await readFile(saved.path, "utf8");
    const parsed = JSON.parse(original) as { requestParameters: { max_time: string }; maxTimeParameter: string; payload: { data: Array<{ goals_overall: number }> }; checksum: string };
    parsed.requestParameters.max_time = 1_664_582_400 as unknown as string;
    parsed.maxTimeParameter = 1_664_582_400 as unknown as string;
    await writeFile(path.join(directory, "numeric.json"), `${JSON.stringify(parsed)}\n`, "utf8");
    const numericName = `A-${MAX_TIME_A}-page1-${"b".repeat(64)}.json`;
    await writeFile(path.join(directory, numericName), `${JSON.stringify(parsed)}\n`, "utf8");

    const milliseconds = structuredClone(JSON.parse(original)) as {
      maxTimeParameter: string;
      requestParameters: { max_time: string };
      checksum: string;
    };
    milliseconds.maxTimeParameter = "1664582400000";
    milliseconds.requestParameters.max_time = "1664582400000";
    await writeFile(path.join(directory, `A-1664582400000-page1-${milliseconds.checksum}.json`), `${JSON.stringify(milliseconds)}\n`, "utf8");

    const mismatched = structuredClone(JSON.parse(original)) as { requestParameters: { max_time: string } };
    mismatched.requestParameters.max_time = "1790812800";
    const mismatchedChecksum = sha256(payload);
    await writeFile(path.join(directory, `A-${MAX_TIME_A}-page1-${mismatchedChecksum}.json`), `${JSON.stringify(mismatched)}\n`, "utf8");

    const tampered = structuredClone(JSON.parse(original)) as { payload: { data: Array<{ goals_overall: number }> } };
    tampered.payload.data[0]!.goals_overall = 99;
    await writeFile(saved.path, `${JSON.stringify(tampered)}\n`, "utf8");

    const inventory = await loadExperimentInventory(directory, EXPECTATIONS_2022);
    expect(inventory.pages).toEqual([]);
    const problems = inventory.problems.join("\n");
    expect(problems).toContain("max_time must be a base-10 string of UNIX seconds.");
    expect(problems).toContain("The stored request parameters do not match the file name.");
    expect(problems).toContain("The cutoff or max_time parameter does not match the planned experiment.");
    expect(problems).toContain("The checksum does not match the payload.");
    const millisecond = inventory.files.find((file) => file.fileName.includes("1664582400000"));
    expect(millisecond?.checksumValid).toBe(true);
    expect(millisecond?.problems.join(" ")).toContain("planned experiment");
    expect(millisecond?.problems.join(" ")).not.toContain("file name");
    expect(inventory.files.some((file) => file.fileName.startsWith(`A-${MAX_TIME_A}-page1-`) && !file.checksumValid)).toBe(true);
  });

  it("reuses a validated page, reports the execution account, and does not spend another request", async () => {
    const experimentDirectory = await tempDir();
    const protectedDirectory = await tempDir();
    const protectedRecord = preserved("A", CUTOFF_A, "17146", providerBody(Number(maxTimeQueryValue(CUTOFF_A))));
    const protectedFile = await preserveExperimentResponse(protectedDirectory, protectedRecord);
    const protectedBytes = await readFile(protectedFile.path);
    let calls = 0;
    const first = allowListedTransport(() => {
      calls += 1;
      return providerBody(calls === 1 ? Number(MAX_TIME_A) : Number(MAX_TIME_B));
    });
    const reportDirectory = await tempDir();
    const executed = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory, reportDirectory),
      execute: true,
      authorizeHistorical: true,
      successfulRequestBudget: 2,
      transport: first.transport,
    });
    expect(calls).toBe(2);
    expect(executed.providerRequests).toBe(2);
    expect(executed.httpRequests).toBe(2);
    expect(executed.plan.executionBlocked).toBe(false);
    expect(executed.plan.plannedPageOneRequests).toEqual([]);
    expect(executed.plan.cachedResponses).toHaveLength(2);
    expect(executed.plan.execution.plannedBeforeExecution.map((request) => request.maxTimeParameter)).toEqual([MAX_TIME_A, MAX_TIME_B]);
    expect(executed.plan.execution.requestsExecuted).toBe(2);
    expect(executed.plan.execution.responsesSavedThisRun).toBe(2);
    expect(executed.plan.execution.responsesValidated).toBe(2);
    expect(executed.plan.execution.responsesReusedFromCache).toBe(0);
    expect(executed.plan.execution.responsesRejectedByValidation).toBe(0);
    expect(executed.plan.execution.requestsRequiredForPageOneCompletion).toBe(0);
    expect(executed.plan.execution.requestsRequiredForDiscoveredPages).toBe(4);
    expect(executed.plan.execution.invalidResponsesCountedAsCached).toBe(0);
    expect(executed.plan.pageComparison?.completeSeasonCoverage).toBe(false);
    expect(executed.plan.pageComparison?.pageOneIsSeasonPopulation).toBe(false);
    expect(executed.plan.pageComparison?.publishedBeforeCutoff).not.toBe("PASS");
    expect(executed.plan.pageComparison?.historicalReconstructionConfidence).not.toBe("PASS");
    expect(executed.plan.pageComparison?.contemporaneousObservation).toBe(false);
    expect(executed.plan.pageComparison?.eligibleForTraining).toBe(false);
    expect(executed.plan.pageComparison?.publicationTimestampPresent).toBe(false);
    expect(executed.plan.provenance.eligibleForTraining).toBe(false);
    expect(executed.productionWrites).toEqual({
      playerSeasonStatistics: 0,
      provenanceReclassifications: 0,
      timestampRewrites: 0,
      prospectivePredictions: 0,
    });
    const storedNames = (await readdir(experimentDirectory)).sort();
    expect(storedNames).toHaveLength(2);
    const beforeReuse = await Promise.all(storedNames.map(async (name) => readFile(path.join(experimentDirectory, name))));
    const second = allowListedTransport(() => {
      calls += 1;
      throw new Error("A validated historical page was requested again.");
    });
    const reused = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory, await tempDir()),
      execute: true,
      authorizeHistorical: true,
      successfulRequestBudget: 0,
      transport: second.transport,
    });
    expect(calls).toBe(2);
    expect(reused.providerRequests).toBe(0);
    expect(reused.httpRequests).toBe(0);
    expect(reused.plan.cachedResponses).toHaveLength(2);
    expect(reused.plan.execution.responsesReusedFromCache).toBe(2);
    expect(reused.plan.execution.responsesSavedThisRun).toBe(0);
    expect(reused.plan.execution.requestsRequiredForPageOneCompletion).toBe(0);
    const afterReuse = await Promise.all(storedNames.map(async (name) => readFile(path.join(experimentDirectory, name))));
    expect(afterReuse.map((bytes) => sha256Hex(bytes))).toEqual(beforeReuse.map((bytes) => sha256Hex(bytes)));
    expect(await readFile(protectedFile.path)).toEqual(protectedBytes);
    const currentSeason = await loadExperimentInventory(protectedDirectory);
    expect(currentSeason.problems).toEqual([]);
    expect(currentSeason.pages.map((page) => page.seasonId)).toEqual(["17146"]);
    const historicalView = await loadExperimentInventory(protectedDirectory, EXPECTATIONS_2022);
    expect(historicalView.pages).toEqual([]);
    expect(historicalView.problems.join("\n")).toContain("does not match the planned experiment");
  });

  it("keeps an invalid response quarantined and does not count it as a cached page", async () => {
    const experimentDirectory = await tempDir();
    const saved = await preserveExperimentResponse(
      experimentDirectory,
      preserved("A", CUTOFF_2022_A, "7704", providerBody(Number(MAX_TIME_A))),
    );
    const parsed = JSON.parse(await readFile(saved.path, "utf8")) as { payload: { data: Array<{ goals_overall: number }> } };
    parsed.payload.data[0]!.goals_overall = 7;
    await writeFile(saved.path, `${JSON.stringify(parsed)}\n`, "utf8");
    let calls = 0;
    await expect(
      runHistoricalSeasonExperiment({
        ...baseRun(experimentDirectory, await tempDir(), await tempDir()),
        execute: true,
        authorizeHistorical: true,
        successfulRequestBudget: 2,
        transport: allowListedTransport(() => {
          calls += 1;
          return providerBody(Number(MAX_TIME_A));
        }).transport,
      }),
    ).rejects.toThrow(/checksum/);
    expect(calls).toBe(0);
    const plan = buildHistoricalSeasonPlan({
      ...planInput(experimentDirectory, await tempDir()),
      inventory: await loadExperimentInventory(experimentDirectory, EXPECTATIONS_2022),
    });
    expect(plan.cachedResponses).toEqual([]);
    expect(plan.executionBlocked).toBe(true);
    expect(plan.execution.responsesValidated).toBe(0);
    expect(plan.execution.responsesRejectedByValidation).toBe(1);
    expect(plan.execution.invalidResponsesCountedAsCached).toBe(0);
    expect(plan.execution.requestsRequiredForPageOneCompletion).toBe(2);
    expect(plan.execution.requestsExecuted).toBe(0);
  });

  it("does not reuse another season and sends no request while recovering offline", async () => {
    const experimentDirectory = await tempDir();
    const otherSeason = providerBody(Number(MAX_TIME_A));
    otherSeason.data[0]!.id = 17146;
    await preserveExperimentResponse(experimentDirectory, preserved("A", CUTOFF_2022_A, "17146", otherSeason));
    await preserveExperimentResponse(experimentDirectory, preserved("A", CUTOFF_2022_A, "7704", providerBody(Number(MAX_TIME_A))));
    await preserveExperimentResponse(experimentDirectory, preserved("B", CUTOFF_2022_B, "7704", providerBody(Number(MAX_TIME_B))));
    const inventory = await loadExperimentInventory(experimentDirectory, EXPECTATIONS_2022);
    const plan = buildHistoricalSeasonPlan({ ...planInput(experimentDirectory, await tempDir()), inventory });
    expect(plan.cachedResponses.map((page) => page.seasonId)).toEqual(["7704", "7704"]);
    expect(plan.protectedExperimentResponsesReused).toBe(0);
    expect(plan.plannedPageOneRequests).toEqual([]);
    expect(plan.execution.responsesValidated).toBe(2);
    let calls = 0;
    const recovered = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, await tempDir(), await tempDir()),
      execute: false,
      inventory,
      transport: allowListedTransport(() => {
        calls += 1;
        throw new Error("Offline recovery called FootyStats.");
      }).transport,
    });
    expect(calls).toBe(0);
    expect(recovered.providerRequests).toBe(0);
    expect(recovered.httpRequests).toBe(0);
    expect(recovered.plan.execution.requestsExecuted).toBe(0);
    expect(recovered.plan.execution.responsesReusedFromCache).toBe(2);
    expect(recovered.productionWrites.playerSeasonStatistics).toBe(0);
    expect(recovered.productionWrites.prospectivePredictions).toBe(0);
  });

  it("revalidates the stored Premier League 2022/2023 responses when the artifact directory is present", async () => {
    const directory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../services/ml/artifacts/player_data/experiments/max-time-2022-2023");
    const protectedDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../services/ml/artifacts/player_data/experiments/max-time");
    const names = await readdir(directory).catch(() => null);
    if (!names) {
      return;
    }
    const before = await Promise.all(names.filter((name) => name.endsWith(".json")).sort().map(async (name) => sha256Hex(await readFile(path.join(directory, name)))));
    const inventory = await loadExperimentInventory(directory, EXPECTATIONS_2022);
    expect(inventory.problems).toEqual([]);
    expect(inventory.pages.map((page) => `${page.label}:${page.seasonId}:${page.page}:${page.requestParameters.max_time}:${page.requestParameters.include}`)).toEqual([
      `A:7704:1:${MAX_TIME_A}:stats`,
      `A:7704:2:${MAX_TIME_A}:stats`,
      `A:7704:3:${MAX_TIME_A}:stats`,
      `B:7704:1:${MAX_TIME_B}:stats`,
      `B:7704:2:${MAX_TIME_B}:stats`,
      `B:7704:3:${MAX_TIME_B}:stats`,
      `B:7704:4:${MAX_TIME_B}:stats`,
    ]);
    expect(inventory.pages.every((page) => page.requestedCutoff === (page.label === "A" ? CUTOFF_2022_A : CUTOFF_2022_B))).toBe(true);
    expect(inventory.pages.every((page) => page.checksum === sha256(page.payload) && page.fileName.endsWith(`-${page.checksum}.json`))).toBe(true);
    const rejectedByCurrentSeason = await loadExperimentInventory(directory);
    expect(rejectedByCurrentSeason.pages).toEqual([]);
    const protectedNames = await readdir(protectedDirectory).catch(() => []);
    if (protectedNames.length > 0) {
      const protectedInventory = await loadExperimentInventory(protectedDirectory);
      expect(protectedInventory.problems).toEqual([]);
      expect(protectedInventory.pages.length).toBe(protectedNames.filter((name) => name.endsWith(".json")).length);
      expect(protectedInventory.pages.every((page) => page.seasonId !== "7704")).toBe(true);
    }
    const after = await Promise.all(names.filter((name) => name.endsWith(".json")).sort().map(async (name) => sha256Hex(await readFile(path.join(directory, name)))));
    expect(after).toEqual(before);
  });
});

function baseRun(experimentDirectory: string, protectedExperimentDirectory: string, reportDirectory: string) {
  return {
    scope: PREMIER_LEAGUE_2022_SCOPE,
    database: SEASON_2022,
    manifestProviderSeasonId: "7704",
    fixtures: kickoffs(["2022-08-05T19:00:00.000Z", "2023-05-28T15:30:00.000Z"]),
    evidence: classifyMatchLevelEvidence({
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
    }),
    reportDirectory,
    experimentDirectory,
    protectedExperimentDirectory,
    observedResponseBytes: 2_280_323,
    observedResponseFiles: 6,
    illustrativePlayersPerSeason: 502,
  };
}

function planInput(experimentDirectory: string, protectedExperimentDirectory: string) {
  return {
    ...baseRun(experimentDirectory, protectedExperimentDirectory, "/tmp/reports"),
    inventory: { directory: experimentDirectory, files: [], pages: [], problems: [] },
  };
}

function allowListedTransport(respond: () => unknown) {
  let attempts = 0;
  return {
    transport: {
      enforcesHttpBudget: true as const,
      mode: "allow-list" as const,
      budget: {
        successfulRequestCap: 2,
        maxAttemptsPerRequest: 2 as const,
        httpRequestCap: 4,
        refreshCompletedPages: false as const,
        allowedRequests: [
          { seasonId: "7704", page: 1, maxTime: Number(MAX_TIME_A) },
          { seasonId: "7704", page: 1, maxTime: Number(MAX_TIME_B) },
        ],
      },
      attemptsUsed: () => attempts,
      successfulSnapshots: () => attempts,
      async leaguePlayers(input: { seasonId: string; page: number; maxTime: number; includeStats: boolean }) {
        if (!input.includeStats || input.page !== 1 || input.seasonId !== "7704") {
          throw new Error("The historical request left season 7704 page 1 with include=stats.");
        }
        attempts += 1;
        return respond();
      },
    },
  };
}

function preserved(label: "A" | "B", cutoff: string, seasonId: string, payload: unknown) {
  return {
    provider: "footystats" as const,
    seasonId,
    label,
    requestedCutoff: cutoff,
    maxTimeParameter: maxTimeQueryValue(cutoff),
    maxTimeFormat: "unix_seconds" as const,
    fetchedAt: "2026-11-10T13:50:50.331Z",
    classification: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" as const,
    semantics: "UNVERIFIED" as const,
    payload,
    checksum: sha256(payload),
    requestParameters: {
      season_id: seasonId,
      page: 1,
      include: "stats" as const,
      max_time: maxTimeQueryValue(cutoff),
    },
    pagination: null,
    productionTablesWritten: false as const,
  };
}

function providerBody(maxTime: number) {
  const earlier = maxTime === Number(MAX_TIME_A);
  const goals = earlier ? 1 : 4;
  return {
    success: true,
    pager: { current_page: 1, max_page: 3, results_per_page: 200, total_results: 400 },
    data: [
      {
        id: 10845,
        full_name: "Vicente Guaita",
        club_team_id: 50,
        club_team_2_id: -1,
        appearances_overall: goals,
        minutes_played_overall: goals * 90,
        minutes_played_home: goals * 45,
        minutes_played_away: goals * 45,
        goals_overall: goals,
        assists_overall: 0,
        yellow_cards_overall: 0,
        red_cards_overall: 0,
        clean_sheets_overall: 0,
        conceded_overall: 1,
        last_match_timestamp: earlier ? 1_662_213_600 : 1_675_000_000,
      },
    ],
  };
}

function kickoffs(values: string[]): SeasonFixture[] {
  return values.map((kickoffTime) => ({ kickoffTime, status: "FINISHED", providerMatchId: null }));
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "historical-snapshot-"));
}
