import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CompletionBudget } from "../src/ingestion/players/max-time-experiment/budget.js";
import { CUTOFF_A, maxTimeQueryValue } from "../src/ingestion/players/max-time-experiment/format.js";
import { classifyMatchLevelEvidence } from "../src/ingestion/players/max-time-experiment/historical-evidence.js";
import { defaultHistoricalDirectories } from "../src/ingestion/players/max-time-experiment/historical-plan.js";
import { historicalExecutionExitCode, runHistoricalSeasonExperiment } from "../src/ingestion/players/max-time-experiment/historical-run.js";
import { loadExperimentInventory } from "../src/ingestion/players/max-time-experiment/inventory.js";
import { preserveExperimentResponse } from "../src/ingestion/players/max-time-experiment/preserve.js";
import { sha256 } from "../src/ingestion/players/normalize.js";
import { PREMIER_LEAGUE_2022_SCOPE } from "../src/ingestion/players/max-time-experiment/scope.js";
import type { SeasonFixture, SeasonResolution } from "../src/ingestion/players/max-time-experiment/types.js";

const CUTOFF_2022_A = "2022-10-01T00:00:00.000Z";
const CUTOFF_2022_B = "2023-03-01T00:00:00.000Z";
const MAX_TIME_A = "1664582400";
const MAX_TIME_B = "1677628800";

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

describe("historical pagination resume", () => {
  it("plans five later pages from cached page 1 without calling the provider", async () => {
    const experimentDirectory = await tempDir();
    const protectedDirectory = await tempDir();
    await storePage(experimentDirectory, "A", 1, 3, 526, "7704");
    await storePage(experimentDirectory, "B", 1, 4, 662, "7704");
    const before = await hashes(experimentDirectory);
    let calls = 0;
    const result = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory),
      execute: false,
      completePages: true,
      successfulRequestBudget: 5,
      transport: throwingTransport(() => {
        calls += 1;
      }),
    });
    expect(calls).toBe(0);
    expect(result.providerRequests).toBe(0);
    expect(result.httpRequests).toBe(0);
    expect(result.plan.dryRun).toBe(true);
    expect(result.plan.executionBlocked).toBe(false);
    expect(result.plan.executionAuthorized).toBe(false);
    expect(result.plan.cachedResponses).toHaveLength(2);
    expect(result.plan.completion.cachedPageOneResponses).toBe(2);
    expect(result.plan.completion.experimentPagination).toBe("INCOMPLETE");
    expect(result.plan.completion.missingPages.map((page) => `${page.label}:${page.page}:${page.seasonId}:${page.maxTimeParameter}`)).toEqual([
      `A:2:7704:${MAX_TIME_A}`,
      `A:3:7704:${MAX_TIME_A}`,
      `B:2:7704:${MAX_TIME_B}`,
      `B:3:7704:${MAX_TIME_B}`,
      `B:4:7704:${MAX_TIME_B}`,
    ]);
    expect(result.plan.completion.missingPages.every((page) => page.requestedCutoff === (page.label === "A" ? CUTOFF_2022_A : CUTOFF_2022_B))).toBe(true);
    expect(result.plan.completion.newSuccessfulRequestsRequired).toBe(5);
    expect(result.plan.completion.maxHttpAttemptsIncludingRetries).toBe(10);
    expect(result.plan.phases.preExecutionPlan.missingPages).toHaveLength(5);
    expect(result.plan.phases.preExecutionPlan.cachedResponses).toBe(2);
    expect(result.plan.phases.executionSummary.requestsExecuted).toBe(0);
    expect(result.plan.phases.executionSummary.responsesSavedThisRun).toBe(0);
    expect(result.plan.phases.executionSummary.responsesReusedFromCache).toBe(2);
    expect(result.plan.phases.postExecutionState.missingPages).toHaveLength(5);
    expect(result.productionWrites).toEqual({
      playerSeasonStatistics: 0,
      provenanceReclassifications: 0,
      timestampRewrites: 0,
      prospectivePredictions: 0,
    });
    expect(await hashes(experimentDirectory)).toEqual(before);
    expect(await readdir(protectedDirectory)).toEqual([]);
  });

  it("refuses completion when page 1 is missing, the pager is missing, or the checksum fails", async () => {
    const missing = await tempDir();
    const missingPlan = await runHistoricalSeasonExperiment({
      ...baseRun(missing, await tempDir()),
      execute: false,
      completePages: true,
      successfulRequestBudget: 5,
    });
    expect(missingPlan.plan.executionBlocked).toBe(true);
    expect(missingPlan.plan.blockedReason).toMatch(/page 1 returns a pager/);
    expect(missingPlan.plan.completion.missingPages).toEqual([]);
    expect(missingPlan.plan.completion.experimentPagination).toBe("UNAVAILABLE");
    expect(missingPlan.providerRequests).toBe(0);

    const noPager = await tempDir();
    await storePage(noPager, "A", 1, 3, 526, "7704", { pager: false });
    await storePage(noPager, "B", 1, 4, 662, "7704");
    const noPagerPlan = await runHistoricalSeasonExperiment({
      ...baseRun(noPager, await tempDir()),
      execute: false,
      completePages: true,
      successfulRequestBudget: 5,
    });
    expect(noPagerPlan.plan.executionBlocked).toBe(true);
    expect(noPagerPlan.plan.completion.missingPages).toEqual([]);
    expect(noPagerPlan.plan.blockedReason).toMatch(/pager/);

    const tampered = await tempDir();
    const saved = await storePage(tampered, "A", 1, 3, 526, "7704");
    await storePage(tampered, "B", 1, 4, 662, "7704");
    const parsed = JSON.parse(await readFile(saved.path, "utf8")) as { payload: { data: Array<{ id: number }> } };
    parsed.payload.data[0]!.id = 999;
    await writeFile(saved.path, `${JSON.stringify(parsed)}\n`, "utf8");
    let calls = 0;
    await expect(
      runHistoricalSeasonExperiment({
        ...baseRun(tampered, await tempDir()),
        execute: true,
        authorizeHistorical: true,
        completePages: true,
        successfulRequestBudget: 5,
        transport: throwingTransport(() => {
          calls += 1;
        }),
      }),
    ).rejects.toThrow(/checksum|pager/);
    expect(calls).toBe(0);
    const inventory = await loadExperimentInventory(tampered, { cutoffA: CUTOFF_2022_A, cutoffB: CUTOFF_2022_B });
    expect(inventory.pages.map((page) => page.label)).toEqual(["B"]);
    expect(inventory.files.some((file) => file.checksumValid === false)).toBe(true);
  });

  it("does not reuse a page from another season or another cutoff", async () => {
    const experimentDirectory = await tempDir();
    await storePage(experimentDirectory, "A", 1, 9, 1_800, "17146");
    await storePage(experimentDirectory, "B", 1, 9, 1_800, "17146");
    await storePage(experimentDirectory, "A", 1, 3, 400, "7704", { cutoff: CUTOFF_A });
    const blocked = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, await tempDir()),
      execute: false,
      completePages: true,
      successfulRequestBudget: 5,
    });
    expect(blocked.plan.executionBlocked).toBe(true);
    expect(blocked.plan.completion.missingPages).toEqual([]);
    expect(blocked.plan.completion.experimentPagination).toBe("UNAVAILABLE");
    expect(JSON.stringify(blocked.plan.completion.missingPages)).not.toContain("17146");

    const mixed = await tempDir();
    await storePage(mixed, "A", 1, 9, 1_800, "17146");
    await storePage(mixed, "A", 1, 3, 526, "7704");
    await storePage(mixed, "B", 1, 4, 662, "7704");
    const planned = await runHistoricalSeasonExperiment({
      ...baseRun(mixed, await tempDir()),
      execute: false,
      completePages: true,
      successfulRequestBudget: 5,
    });
    expect(planned.plan.executionBlocked).toBe(false);
    expect(planned.plan.completion.missingPages).toHaveLength(5);
    expect(planned.plan.completion.missingPages.every((page) => page.seasonId === "7704" && page.page > 1)).toBe(true);
  });

  it("keeps the budget equal to the new pages and still requires explicit authorization", async () => {
    const experimentDirectory = await tempDir();
    await storePage(experimentDirectory, "A", 1, 3, 526, "7704");
    await storePage(experimentDirectory, "B", 1, 4, 662, "7704");
    const shortBudget = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, await tempDir()),
      execute: false,
      completePages: true,
      successfulRequestBudget: 4,
    });
    expect(shortBudget.plan.executionBlocked).toBe(true);
    expect(shortBudget.plan.blockedReason).toMatch(/needs 5 successful requests/);
    expect(shortBudget.providerRequests).toBe(0);

    let calls = 0;
    await expect(
      runHistoricalSeasonExperiment({
        ...baseRun(experimentDirectory, await tempDir()),
        execute: true,
        authorizeHistorical: true,
        completePages: true,
        successfulRequestBudget: 8,
        transport: throwingTransport(() => {
          calls += 1;
        }),
      }),
    ).rejects.toThrow(/needs 5 successful requests/);
    await expect(
      runHistoricalSeasonExperiment({
        ...baseRun(experimentDirectory, await tempDir()),
        execute: true,
        authorizeHistorical: false,
        completePages: true,
        successfulRequestBudget: 5,
        transport: throwingTransport(() => {
          calls += 1;
        }),
      }),
    ).rejects.toThrow(/authorize-historical/);
    await expect(
      runHistoricalSeasonExperiment({
        ...baseRun(experimentDirectory, await tempDir()),
        execute: true,
        authorizeHistorical: true,
        completePages: false,
        successfulRequestBudget: 5,
        transport: throwingTransport(() => {
          calls += 1;
        }),
      }),
    ).rejects.toThrow(/needs 0 successful requests/);
    expect(calls).toBe(0);
  });

  it("downloads only missing pages once, then reports completion without another request", async () => {
    const experimentDirectory = await tempDir();
    const protectedDirectory = await tempDir();
    const pageOneA = await storePage(experimentDirectory, "A", 1, 3, 526, "7704");
    const pageOneB = await storePage(experimentDirectory, "B", 1, 4, 662, "7704");
    await storePage(experimentDirectory, "A", 2, 3, 526, "7704");
    const pageOneBefore = [await readFile(pageOneA.path), await readFile(pageOneB.path)];
    const seen: Array<{ seasonId: string; page: number; maxTime: number; includeStats: boolean }> = [];
    let budget: CompletionBudget | undefined;
    const executed = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory),
      execute: true,
      authorizeHistorical: true,
      completePages: true,
      successfulRequestBudget: 4,
      createTransport: (nextBudget) => {
        budget = nextBudget;
        return {
          enforcesHttpBudget: true,
          mode: "allow-list",
          budget: nextBudget,
          attemptsUsed: () => seen.length,
          successfulSnapshots: () => seen.length,
          async leaguePlayers(request) {
            seen.push(request);
            const maxPage = request.maxTime === Number(MAX_TIME_A) ? 3 : 4;
            const total = request.maxTime === Number(MAX_TIME_A) ? 526 : 662;
            return providerBody(request.page, maxPage, total, 2_000 + request.page + request.maxTime);
          },
        };
      },
    });
    expect(seen.map((request) => `${request.seasonId}:${request.page}:${request.maxTime}:${request.includeStats}`)).toEqual([
      `7704:3:${MAX_TIME_A}:true`,
      `7704:2:${MAX_TIME_B}:true`,
      `7704:3:${MAX_TIME_B}:true`,
      `7704:4:${MAX_TIME_B}:true`,
    ]);
    expect(budget).toMatchObject({
      successfulRequestCap: 4,
      maxAttemptsPerRequest: 2,
      httpRequestCap: 8,
      refreshCompletedPages: false,
    });
    expect(budget?.allowedRequests.some((request) => request.page === 1)).toBe(false);
    expect(executed.providerRequests).toBe(4);
    expect(executed.httpRequests).toBe(4);
    expect(executed.plan.execution.responsesSavedThisRun).toBe(4);
    expect(executed.plan.execution.responsesReusedFromCache).toBe(3);
    expect(executed.plan.phases.preExecutionPlan.missingPages).toHaveLength(4);
    expect(executed.plan.phases.preExecutionPlan.cachedResponses).toBe(3);
    expect(executed.plan.phases.executionSummary.responsesSavedThisRun).toBe(4);
    expect(executed.plan.phases.executionSummary.responsesValidated).toBe(4);
    expect(executed.plan.phases.executionSummary.responsesReusedFromCache).toBe(3);
    expect(executed.plan.phases.postExecutionState.missingPages).toEqual([]);
    expect(executed.plan.phases.postExecutionState.newSuccessfulRequestsRequired).toBe(0);
    expect(executed.plan.phases.postExecutionState.experimentPagination).toBe("COMPLETE");
    expect(executed.plan.completion.experimentPagination).toBe("COMPLETE");
    expect(executed.plan.executionBlocked).toBe(false);
    expect(executed.plan.executionSucceeded).toBe(true);
    expect(executed.plan.blockedReason).toBeNull();
    expect(historicalExecutionExitCode({ execute: true, executionBlocked: executed.plan.executionBlocked })).toBe(0);
    expect(executed.plan.provenance.eligibleForTraining).toBe(false);
    expect(executed.plan.provenance.publicationTimestampsFabricated).toBe(false);
    expect(executed.productionWrites.playerSeasonStatistics).toBe(0);
    expect(executed.productionWrites.prospectivePredictions).toBe(0);
    expect([await readFile(pageOneA.path), await readFile(pageOneB.path)]).toEqual(pageOneBefore);

    let repeatCalls = 0;
    const repeated = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory),
      execute: true,
      authorizeHistorical: true,
      completePages: true,
      successfulRequestBudget: 0,
      transport: throwingTransport(() => {
        repeatCalls += 1;
      }),
    });
    expect(repeatCalls).toBe(0);
    expect(repeated.providerRequests).toBe(0);
    expect(repeated.httpRequests).toBe(0);
    expect(repeated.plan.completion.missingPages).toEqual([]);
    expect(repeated.plan.completion.newSuccessfulRequestsRequired).toBe(0);
    expect(repeated.plan.completion.experimentPagination).toBe("COMPLETE");
    expect(repeated.plan.execution.responsesSavedThisRun).toBe(0);
    expect(repeated.plan.phases.postExecutionState.experimentPagination).toBe("COMPLETE");
    expect(repeated.productionWrites.prospectivePredictions).toBe(0);
  });

  it("keeps an authorized budget of 5 when the remaining requirement falls to 0", async () => {
    const experimentDirectory = await tempDir();
    const protectedDirectory = await tempDir();
    await storePage(experimentDirectory, "A", 1, 3, 526, "7704");
    await storePage(experimentDirectory, "B", 1, 4, 662, "7704");
    let httpAttempts = 0;
    const seen: Array<{ seasonId: string; page: number; maxTime: number; includeStats: boolean }> = [];
    const executed = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory),
      execute: true,
      authorizeHistorical: true,
      completePages: true,
      successfulRequestBudget: 5,
      createTransport: (budget) => ({
        enforcesHttpBudget: true,
        mode: "allow-list",
        budget,
        attemptsUsed: () => httpAttempts,
        successfulSnapshots: () => seen.length,
        async leaguePlayers(request) {
          httpAttempts += request.page === 2 && request.maxTime === Number(MAX_TIME_A) ? 2 : 1;
          seen.push(request);
          const snapshotA = request.maxTime === Number(MAX_TIME_A);
          return providerBody(request.page, snapshotA ? 3 : 4, snapshotA ? 526 : 662, 4_000 + request.page + request.maxTime);
        },
      }),
    });
    expect(seen.map((request) => `${request.seasonId}:${request.page}:${request.maxTime}`)).toEqual([
      `7704:2:${MAX_TIME_A}`,
      `7704:3:${MAX_TIME_A}`,
      `7704:2:${MAX_TIME_B}`,
      `7704:3:${MAX_TIME_B}`,
      `7704:4:${MAX_TIME_B}`,
    ]);
    expect(new Set(seen.map((request) => `${request.seasonId}:${request.page}:${request.maxTime}`)).size).toBe(5);
    expect(executed.providerRequests).toBe(5);
    expect(executed.httpRequests).toBe(6);
    expect(executed.plan.executed).toBe(true);
    expect(executed.plan.dryRun).toBe(false);
    expect(executed.plan.executionAuthorized).toBe(true);
    expect(executed.plan.executionSucceeded).toBe(true);
    expect(executed.plan.executionBlocked).toBe(false);
    expect(executed.plan.blockedReason).toBeNull();
    expect(executed.plan.completion.experimentPagination).toBe("COMPLETE");
    expect(executed.plan.completion.missingPages).toEqual([]);
    expect(executed.plan.completion.newSuccessfulRequestsRequired).toBe(0);
    expect(executed.plan.phases.preExecutionPlan.missingPages).toHaveLength(5);
    expect(executed.plan.phases.preExecutionPlan.cachedResponses).toBe(2);
    expect(executed.plan.phases.postExecutionState.missingPages).toEqual([]);
    expect(executed.plan.phases.postExecutionState.newSuccessfulRequestsRequired).toBe(0);
    expect(executed.plan.phases.postExecutionState.experimentPagination).toBe("COMPLETE");
    expect(executed.plan.requestAccounting).toEqual({
      preExecutionRequestsRequired: 5,
      configuredSuccessfulRequestBudget: 5,
      configuredHttpAttemptBudget: 10,
      requestsExecuted: 5,
      httpAttemptsConsumed: 6,
      remainingRequestsRequired: 0,
      postExecutionPagination: "COMPLETE",
    });
    expect(executed.plan.execution.responsesSavedThisRun).toBe(5);
    expect(executed.plan.execution.responsesReusedFromCache).toBe(2);
    expect(executed.plan.execution.responsesRejectedByValidation).toBe(0);
    expect(historicalExecutionExitCode({ execute: true, executionBlocked: executed.plan.executionBlocked })).toBe(0);
    expect(executed.plan.provenance.persistedLabel).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(executed.plan.provenance.eligibleForTraining).toBe(false);
    expect(executed.plan.provenance.publicationTimestampsFabricated).toBe(false);
    expect(executed.productionWrites).toEqual({
      playerSeasonStatistics: 0,
      provenanceReclassifications: 0,
      timestampRewrites: 0,
      prospectivePredictions: 0,
    });
    const stored = (await readdir(experimentDirectory)).filter((name) => name.endsWith(".json"));
    expect(stored).toHaveLength(7);
    for (const name of stored) {
      const record = JSON.parse(await readFile(path.join(experimentDirectory, name), "utf8")) as {
        classification: string;
        semantics: string;
        productionTablesWritten: boolean;
      };
      expect(record.classification).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
      expect(record.semantics).toBe("UNVERIFIED");
      expect(record.productionTablesWritten).toBe(false);
    }

    let repeatCalls = 0;
    const repeated = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory),
      execute: true,
      authorizeHistorical: true,
      completePages: true,
      successfulRequestBudget: 0,
      transport: throwingTransport(() => {
        repeatCalls += 1;
      }),
    });
    expect(repeatCalls).toBe(0);
    expect(repeated.providerRequests).toBe(0);
    expect(repeated.httpRequests).toBe(0);
    expect(repeated.plan.executionBlocked).toBe(false);
    expect(repeated.plan.executionSucceeded).toBe(true);
    expect(repeated.plan.completion.experimentPagination).toBe("COMPLETE");
    expect(repeated.plan.completion.newSuccessfulRequestsRequired).toBe(0);
    expect(repeated.plan.cachedResponses).toHaveLength(7);
    expect(repeated.plan.execution.responsesSavedThisRun).toBe(0);
    expect(repeated.plan.requestAccounting.preExecutionRequestsRequired).toBe(0);
    expect(repeated.plan.requestAccounting.remainingRequestsRequired).toBe(0);
    expect(historicalExecutionExitCode({ execute: true, executionBlocked: repeated.plan.executionBlocked })).toBe(0);
    expect(await readdir(protectedDirectory)).toEqual([]);

    let refusedCalls = 0;
    await expect(
      runHistoricalSeasonExperiment({
        ...baseRun(experimentDirectory, protectedDirectory),
        execute: true,
        authorizeHistorical: true,
        completePages: true,
        successfulRequestBudget: 5,
        transport: throwingTransport(() => {
          refusedCalls += 1;
        }),
      }),
    ).rejects.toThrow(/needs 0 successful requests/);
    expect(refusedCalls).toBe(0);

    const tamperedName = stored.find((name) => name.includes("-page2-"));
    expect(tamperedName).toBeTruthy();
    const tamperedPath = path.join(experimentDirectory, tamperedName ?? "");
    const tampered = JSON.parse(await readFile(tamperedPath, "utf8")) as { payload: { data: Array<{ id: number }> } };
    tampered.payload.data[0]!.id = 999_999;
    await writeFile(tamperedPath, `${JSON.stringify(tampered)}\n`, "utf8");
    const invalid = await runHistoricalSeasonExperiment({
      ...baseRun(experimentDirectory, protectedDirectory),
      execute: false,
      completePages: true,
      successfulRequestBudget: 0,
      transport: throwingTransport(() => {
        throw new Error("An invalid cached page was requested.");
      }),
    });
    expect(invalid.providerRequests).toBe(0);
    expect(invalid.httpRequests).toBe(0);
    expect(invalid.plan.executionBlocked).toBe(true);
    expect(invalid.plan.blockedReason).toMatch(/checksum/);
    expect(invalid.plan.completion.experimentPagination).not.toBe("COMPLETE");
    expect(invalid.plan.validationLayers.fileValidation).toBe("FAIL");
    expect(invalid.plan.validationLayers.verifiedHistoricalPublication).toBe("UNVERIFIED");
    expect(invalid.productionWrites.playerSeasonStatistics).toBe(0);
    expect(invalid.productionWrites.prospectivePredictions).toBe(0);
  });

  it("reports a partial provider failure without claiming that no request was sent", async () => {
    const experimentDirectory = await tempDir();
    const protectedDirectory = await tempDir();
    await storePage(experimentDirectory, "A", 1, 3, 526, "7704");
    await storePage(experimentDirectory, "B", 1, 4, 662, "7704");
    let calls = 0;
    let caught: unknown;
    try {
      await runHistoricalSeasonExperiment({
        ...baseRun(experimentDirectory, protectedDirectory),
        execute: true,
        authorizeHistorical: true,
        completePages: true,
        successfulRequestBudget: 5,
        createTransport: (budget) => ({
          enforcesHttpBudget: true,
          mode: "allow-list",
          budget,
          attemptsUsed: () => calls,
          successfulSnapshots: () => Math.min(calls, 2),
          async leaguePlayers(request) {
            calls += 1;
            if (calls > 2) {
              throw new Error("provider returned 500");
            }
            const snapshotA = request.maxTime === Number(MAX_TIME_A);
            return providerBody(request.page, snapshotA ? 3 : 4, snapshotA ? 526 : 662, 5_000 + request.page);
          },
        }),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = caught instanceof Error ? caught.message : "";
    expect(message).toMatch(/Successful requests: 2/);
    expect(message).toMatch(/HTTP attempts: 3/);
    expect(message).toMatch(/Responses saved this run: 2/);
    expect(message).toMatch(/Pages still missing: 3/);
    expect(message).toMatch(/provider returned 500/);
    expect(message).not.toMatch(/No provider request was sent/);
    expect(calls).toBe(3);
    const names = (await readdir(experimentDirectory)).filter((name) => name.endsWith(".json"));
    expect(names).toHaveLength(4);
    expect(historicalExecutionExitCode({ execute: true, executionBlocked: true })).toBe(2);
    expect(historicalExecutionExitCode({ execute: false, executionBlocked: true })).toBe(0);
  });

  it("reads the completed Premier League 2022/2023 cache without another request", async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const directories = defaultHistoricalDirectories(repoRoot);
    const names = await readdir(directories.experimentDirectory).catch(() => null);
    if (!names) {
      return;
    }
    const before = await hashes(directories.experimentDirectory);
    const protectedBefore = await hashes(directories.protectedExperimentDirectory);
    const result = await runHistoricalSeasonExperiment({
      ...baseRun(directories.experimentDirectory, directories.protectedExperimentDirectory),
      execute: false,
      completePages: true,
      successfulRequestBudget: 0,
      reportDirectory: await tempDir(),
      transport: throwingTransport(() => {
        throw new Error("The stored-cache dry run called FootyStats.");
      }),
    });
    expect(result.plan.dryRun).toBe(true);
    expect(result.providerRequests).toBe(0);
    expect(result.httpRequests).toBe(0);
    expect(result.plan.executionBlocked).toBe(false);
    expect(result.plan.executionSucceeded).toBe(false);
    expect(result.plan.cachedResponses).toHaveLength(7);
    expect(result.plan.completion.missingPages).toEqual([]);
    expect(result.plan.completion.newSuccessfulRequestsRequired).toBe(0);
    expect(result.plan.completion.experimentPagination).toBe("COMPLETE");
    expect(result.plan.requestAccounting).toMatchObject({
      preExecutionRequestsRequired: 0,
      configuredSuccessfulRequestBudget: 0,
      requestsExecuted: 0,
      httpAttemptsConsumed: 0,
      remainingRequestsRequired: 0,
      postExecutionPagination: "COMPLETE",
    });
    expect(result.plan.pageComparison?.snapshots.map((snapshot) => `${snapshot.label}:${snapshot.playerCount}:${snapshot.coverage}:${snapshot.pagesLoaded.join(",")}`)).toEqual([
      "A:526:COMPLETE:1,2,3",
      "B:662:COMPLETE:1,2,3,4",
    ]);
    expect(result.plan.pageComparison?.clubAssignmentChanges.every((change) => change.verifiedTransfer === false)).toBe(true);
    expect(result.plan.pageComparison?.clubAssignmentChanges).toHaveLength(result.plan.pageComparison?.statisticalSummary.changesByField.club ?? -1);
    expect(result.plan.validationLayers.fileValidation).toBe("PASS");
    expect(result.plan.validationLayers.independentHistoricalStatistics).toBe("UNVERIFIED");
    expect(result.plan.validationLayers.verifiedHistoricalPublication).toBe("UNVERIFIED");
    expect(result.plan.pageComparison?.featureReadiness.experimentalSnapshotsEligibleForProductionTraining).toBe(false);
    expect(result.plan.pageComparison?.featureReadiness.productionFeaturesCreated).toBe(false);
    expect(result.plan.provenance.persistedLabel).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(result.productionWrites.playerSeasonStatistics).toBe(0);
    expect(result.productionWrites.prospectivePredictions).toBe(0);
    expect(await hashes(directories.experimentDirectory)).toEqual(before);
    expect(await hashes(directories.protectedExperimentDirectory)).toEqual(protectedBefore);
  });
});

function baseRun(experimentDirectory: string, protectedExperimentDirectory: string) {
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
    reportDirectory: path.join(experimentDirectory, "reports"),
    experimentDirectory,
    protectedExperimentDirectory,
    observedResponseBytes: 0,
    observedResponseFiles: 0,
    illustrativePlayersPerSeason: 502,
  };
}

function throwingTransport(onCall: () => void) {
  return {
    enforcesHttpBudget: true as const,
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
      onCall();
      throw new Error("A historical completion request was sent.");
    },
  };
}

async function storePage(
  directory: string,
  label: "A" | "B",
  page: number,
  maxPage: number,
  totalResults: number,
  seasonId: string,
  options: { pager?: boolean; cutoff?: string } = {},
) {
  const cutoff = options.cutoff ?? (label === "A" ? CUTOFF_2022_A : CUTOFF_2022_B);
  const payload = providerBody(page, maxPage, totalResults, 1_000 + page, options.pager !== false);
  return preserveExperimentResponse(directory, {
    provider: "footystats",
    seasonId,
    label,
    requestedCutoff: cutoff,
    maxTimeParameter: maxTimeQueryValue(cutoff),
    maxTimeFormat: "unix_seconds",
    fetchedAt: "2026-11-10T13:50:50.331Z",
    classification: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    semantics: "UNVERIFIED",
    payload,
    checksum: sha256(payload),
    requestParameters: {
      season_id: seasonId,
      page,
      include: "stats",
      max_time: maxTimeQueryValue(cutoff),
    },
    pagination: null,
    productionTablesWritten: false,
  });
}

function providerBody(page: number, maxPage: number, totalResults: number, playerId: number, includePager = true) {
  return {
    success: true,
    ...(includePager
      ? { pager: { current_page: page, max_page: maxPage, results_per_page: 200, total_results: totalResults } }
      : {}),
    data: [
      {
        id: playerId,
        full_name: "Test Player",
        appearances_overall: page,
        goals_overall: 1,
      },
    ],
  };
}

function kickoffs(values: string[]): SeasonFixture[] {
  return values.map((kickoffTime) => ({ kickoffTime, status: "FINISHED", providerMatchId: null }));
}

async function hashes(directory: string): Promise<string[]> {
  const names = (await readdir(directory).catch(() => [] as string[])).filter((name) => name.endsWith(".json")).sort();
  return Promise.all(names.map(async (name) => sha256Hex(await readFile(path.join(directory, name)))));
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "historical-pagination-"));
}
