import { sha256 } from "../normalize.js";
import {
  assertCompletionBudget,
  assertTransportEnforcesBudget,
  ExperimentBudgetError,
  type AllowListedLeaguePlayersTransport,
  type BudgetedLeaguePlayersTransport,
  type CompletionBudget,
  type UnbudgetedTransport,
} from "./budget.js";
import { compareMaxTimeSnapshots } from "./compare.js";
import { loadExperimentInventory, type ExperimentInventory, type StoredExperimentPage } from "./inventory.js";
import { pageRequestKey, planHistoricalPages, type PaginationPlan, type PlannedPageRequest } from "./pagination-plan.js";
import { snapshotFromLeaguePlayersPage, snapshotFromLeaguePlayersPages, type ProviderPlayerPage } from "./parse.js";
import { preserveExperimentResponse } from "./preserve.js";
import {
  buildExperimentPlan,
  buildValidationReport,
  reportPhaseProblems,
  requestPlanFromPage,
  writeMaxTimeReport,
  type ExecutionSummary,
  type MaxTimeExperimentPlan,
  type MaxTimeValidationReport,
} from "./report.js";
import { CURRENT_SEASON_SCOPE, type ExperimentScope } from "./scope.js";
import type { ExperimentSnapshot, KnownTransfer, MaxTimeExperimentReadModel } from "./types.js";

export interface MaxTimeExperimentRunResult {
  plan: MaxTimeExperimentPlan;
  report: MaxTimeValidationReport;
  written: { jsonPath: string; markdownPath: string };
  providerRequests: number;
  httpRequests: number;
  rawFiles: string[];
  productionWrites: {
    playerSeasonStatistics: 0;
    provenanceReclassifications: 0;
    timestampRewrites: 0;
  };
}

type ExperimentTransport = BudgetedLeaguePlayersTransport | AllowListedLeaguePlayersTransport | UnbudgetedTransport;

export async function runMaxTimeExperiment(input: {
  execute: boolean;
  completePages?: boolean;
  successfulRequestBudget?: number;
  reader: MaxTimeExperimentReadModel;
  reportDirectory: string;
  experimentDirectory: string;
  knownTransfers?: KnownTransfer[];
  scope?: ExperimentScope;
  transport?: ExperimentTransport;
  createTransport?: (request: {
    mode: "page-1" | "allow-list";
    allowed: PlannedPageRequest[];
    budget: CompletionBudget;
  }) => ExperimentTransport;
  now?: () => Date;
}): Promise<MaxTimeExperimentRunResult> {
  const scope = input.scope ?? CURRENT_SEASON_SCOPE;
  const season = await input.reader.premierLeagueSeason();
  let inventory = await loadExperimentInventory(input.experimentDirectory);
  const storedSeasonIds = [...new Set(inventory.pages.map((page) => page.seasonId))];
  const seasonId =
    season.status === "FOUND"
      ? season.season.providerSeasonId
      : !input.execute && storedSeasonIds.length === 1
        ? storedSeasonIds[0] ?? null
        : null;
  const stored = season.status === "FOUND" ? await input.reader.currentObservation(season.season) : null;
  const fixtures = season.status === "FOUND" ? await input.reader.fixtures(season.season.internalSeasonId) : [];
  const firstAppearances = season.status === "FOUND" ? await input.reader.firstAppearances(season.season.internalSeasonId) : [];
  const matchParticipation = season.status === "FOUND" ? await input.reader.matchParticipation(season.season.internalSeasonId) : [];
  const datedMemberships = season.status === "FOUND" ? await input.reader.datedMemberships(season.season.internalSeasonId) : [];
  const preExecutionPlan = planHistoricalPages({
    inventory,
    seasonId,
    configuredBudget: input.successfulRequestBudget,
    scope,
  });
  const page1Missing = preExecutionPlan.missingPages.filter((page) => page.page === 1);
  const toFetch = input.execute ? (input.completePages ? preExecutionPlan.missingPages : page1Missing) : [];
  const clock = input.now ?? (() => new Date());
  const rawFiles: string[] = [];
  const pagesRequested: ExecutionSummary["pagesRequested"] = [];
  const pagesSkippedBecauseStored: ExecutionSummary["pagesSkippedBecauseStored"] = [];
  let providerRequests = 0;
  let httpRequests = 0;
  let requestError: string | null = null;
  let activeTransport: ExperimentTransport | undefined;

  try {
    if (input.execute) {
      if (season.status !== "FOUND" || !seasonId) {
        throw new ExperimentBudgetError(`Premier League 2026/2027 is ${season.status}. No provider request was sent.`);
      }
      if (inventory.problems.length > 0 || preExecutionPlan.blockedReason) {
        throw new ExperimentBudgetError(preExecutionPlan.blockedReason ?? "Stored experiment files failed audit. No provider request was sent.");
      }
      if (preExecutionPlan.applicableBudget.refreshCompletedPages !== false) {
        throw new ExperimentBudgetError("Completed experimental pages are not refreshed. No provider request was sent.");
      }
      if (toFetch.length > 0) {
        activeTransport = await authorizeTransport(input, toFetch, preExecutionPlan);
        const started = attemptsUsed(activeTransport);
        for (const request of toFetch) {
          if (request.seasonId !== seasonId) {
            throw new ExperimentBudgetError("The experiment refused a season outside Premier League 2026/2027. No further provider request was sent.");
          }
          if (pageIsStored(inventory, request)) {
            pagesSkippedBecauseStored.push(summarizeRequest(request));
            continue;
          }
          const body = await activeTransport.leaguePlayers({
            seasonId: request.seasonId,
            page: request.page,
            maxTime: request.maxTime,
            includeStats: true,
          });
          const fetchedAt = clock().toISOString();
          const snapshot = snapshotFromLeaguePlayersPage({
            label: request.label,
            requestedCutoff: request.requestedCutoff,
            maxTimeParameter: request.maxTimeParameter,
            fetchedAt,
            page: body,
          });
          const saved = await preserveExperimentResponse(input.experimentDirectory, {
            provider: "footystats",
            seasonId,
            label: request.label,
            requestedCutoff: request.requestedCutoff,
            maxTimeParameter: request.maxTimeParameter,
            maxTimeFormat: "unix_seconds",
            fetchedAt,
            classification: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
            semantics: "UNVERIFIED",
            payload: body,
            checksum: sha256(body),
            requestParameters: {
              season_id: seasonId,
              page: request.page,
              include: "stats",
              max_time: request.maxTimeParameter,
            },
            pagination: snapshot.pagination,
            productionTablesWritten: false,
          });
          rawFiles.push(saved.path);
          pagesRequested.push(summarizeRequest(request));
          providerRequests += 1;
        }
        httpRequests = attemptsUsed(activeTransport) - started;
        inventory = await loadExperimentInventory(input.experimentDirectory);
      }
    }
  } catch (error) {
    if (activeTransport) {
      httpRequests = attemptsUsed(activeTransport);
    }
    requestError = error instanceof Error ? error.message : "The provider request failed.";
    inventory = await loadExperimentInventory(input.experimentDirectory);
    await writeCompletedReport({
      input,
      season,
      stored,
      fixtures,
      firstAppearances,
      matchParticipation,
      datedMemberships,
      inventory,
      preExecutionPlan,
      executionSummary: executionSummary({
        attempted: input.execute,
        pagesRequested,
        pagesSkippedBecauseStored,
        providerRequests,
        httpRequests,
        requestError,
        reusedStoredResponses: preExecutionPlan.availableResponses.length,
      }),
      scope,
      seasonId,
      providerRequests,
      httpRequests,
      requestError,
      now: clock,
    });
    throw error;
  }

  const written = await writeCompletedReport({
    input,
    season,
    stored,
    fixtures,
    firstAppearances,
    matchParticipation,
    datedMemberships,
    inventory,
    preExecutionPlan,
    executionSummary: executionSummary({
      attempted: input.execute,
      pagesRequested,
      pagesSkippedBecauseStored,
      providerRequests,
      httpRequests,
      requestError,
      reusedStoredResponses: preExecutionPlan.availableResponses.length,
    }),
    scope,
    seasonId,
    providerRequests,
    httpRequests,
    requestError,
    now: clock,
  });
  return {
    ...written,
    providerRequests,
    httpRequests,
    rawFiles,
    productionWrites: { playerSeasonStatistics: 0, provenanceReclassifications: 0, timestampRewrites: 0 },
  };
}

async function authorizeTransport(
  input: {
    completePages?: boolean;
    successfulRequestBudget?: number;
    transport?: ExperimentTransport;
    createTransport?: (request: {
      mode: "page-1" | "allow-list";
      allowed: PlannedPageRequest[];
      budget: CompletionBudget;
    }) => ExperimentTransport;
  },
  toFetch: PlannedPageRequest[],
  pagination: PaginationPlan,
): Promise<BudgetedLeaguePlayersTransport | AllowListedLeaguePlayersTransport> {
  if (input.completePages) {
    if (input.successfulRequestBudget === undefined) {
      throw new ExperimentBudgetError("--complete-pages requires --budget. No provider request was sent.");
    }
    const budget: CompletionBudget = {
      successfulRequestCap: input.successfulRequestBudget,
      maxAttemptsPerRequest: 2,
      httpRequestCap: input.successfulRequestBudget * 2,
      refreshCompletedPages: false,
      allowedRequests: toFetch.map((request) => ({
        seasonId: request.seasonId,
        page: request.page,
        maxTime: request.maxTime,
      })),
    };
    assertCompletionBudget(budget, toFetch.length);
    if (pagination.applicableBudget.exceedsBudget) {
      throw new ExperimentBudgetError(
        `The plan needs ${toFetch.length} successful requests and the configured budget is ${input.successfulRequestBudget}. No provider request was sent.`,
      );
    }
    const transport = input.transport ?? input.createTransport?.({ mode: "allow-list", allowed: toFetch, budget });
    if (!isAllowListed(transport)) {
      throw new ExperimentBudgetError("Missing pages require the allow-listed transport. No provider request was sent.");
    }
    for (const request of toFetch) {
      const key = pageRequestKey(request);
      const allowed = transport.budget.allowedRequests.some((candidate) => pageRequestKey(candidate) === key);
      if (!allowed) {
        throw new ExperimentBudgetError(`Page ${request.label} ${request.page} is outside the allow-list. No provider request was sent.`);
      }
    }
    return transport;
  }
  if (toFetch.some((request) => request.page !== 1) || toFetch.length > 2) {
    throw new ExperimentBudgetError("The default execution fetches missing page 1 only. Pass --complete-pages with a budget for later pages.");
  }
  const transport = input.transport ?? input.createTransport?.({
    mode: "page-1",
    allowed: toFetch,
    budget: {
      successfulRequestCap: toFetch.length,
      maxAttemptsPerRequest: 2,
      httpRequestCap: toFetch.length * 2,
      refreshCompletedPages: false,
      allowedRequests: [],
    },
  });
  assertTransportEnforcesBudget(transport);
  return transport;
}

function isAllowListed(transport: ExperimentTransport | undefined): transport is AllowListedLeaguePlayersTransport {
  return transport !== undefined && "mode" in transport && transport.mode === "allow-list";
}

function attemptsUsed(transport: ExperimentTransport): number {
  return "attemptsUsed" in transport ? transport.attemptsUsed() : 0;
}

async function writeCompletedReport(input: {
  input: {
    execute: boolean;
    completePages?: boolean;
    reportDirectory: string;
    experimentDirectory: string;
    knownTransfers?: KnownTransfer[];
  };
  season: Awaited<ReturnType<MaxTimeExperimentReadModel["premierLeagueSeason"]>>;
  stored: Awaited<ReturnType<MaxTimeExperimentReadModel["currentObservation"]>> | null;
  fixtures: Awaited<ReturnType<MaxTimeExperimentReadModel["fixtures"]>>;
  firstAppearances: Awaited<ReturnType<MaxTimeExperimentReadModel["firstAppearances"]>>;
  matchParticipation: Awaited<ReturnType<MaxTimeExperimentReadModel["matchParticipation"]>>;
  datedMemberships: Awaited<ReturnType<MaxTimeExperimentReadModel["datedMemberships"]>>;
  inventory: ExperimentInventory;
  preExecutionPlan: PaginationPlan;
  executionSummary: ExecutionSummary;
  scope: ExperimentScope;
  seasonId: string | null;
  providerRequests: number;
  httpRequests: number;
  requestError: string | null;
  now: () => Date;
}): Promise<Pick<MaxTimeExperimentRunResult, "plan" | "report" | "written">> {
  const seasonId = input.seasonId ?? (input.season.status === "FOUND" ? input.season.season.providerSeasonId : null);
  const postExecutionState = planHistoricalPages({
    inventory: input.inventory,
    seasonId,
    scope: input.scope,
  });
  const phases = {
    preExecutionPlan: input.preExecutionPlan,
    executionSummary: input.executionSummary,
    postExecutionState,
  };
  const historical = snapshotsFromInventory(input.inventory, seasonId);
  const responsesReady = input.requestError === null && historical.length > 0;
  const executed = input.input.execute && input.requestError === null && input.providerRequests > 0;
  const plan = buildExperimentPlan({
    season: input.season,
    reportDirectory: input.input.reportDirectory,
    experimentDirectory: input.input.experimentDirectory,
    executed,
    providerRequests: input.providerRequests,
    httpRequests: input.httpRequests,
    requests: postExecutionState.missingPages.filter((page) => page.page === 1).map(requestPlanFromPage),
    pagination: postExecutionState,
    audit: {
      storedResponses: input.inventory.pages.filter((page) => page.seasonId === seasonId).length,
      checksumFailures: input.inventory.files.filter((file) => !file.checksumValid).length,
      problems: [...input.inventory.problems, ...reportPhaseProblems(phases)],
    },
  });
  const snapshots = [...historical, ...(input.stored?.snapshot ? [input.stored.snapshot] : [])];
  const comparison = compareMaxTimeSnapshots({
    snapshots,
    fixtures: input.fixtures,
    firstAppearances: input.firstAppearances,
    knownTransfers: input.input.knownTransfers ?? [],
    matchParticipation: input.matchParticipation,
    datedMemberships: input.datedMemberships,
    executed: responsesReady,
  });
  const report = buildValidationReport({
    generatedAt: input.now().toISOString(),
    executed,
    providerRequests: input.providerRequests,
    httpRequests: input.httpRequests,
    plan,
    phases,
    stored: input.stored,
    snapshots,
    comparison,
    requestError: input.requestError,
  });
  return { plan, report, written: await writeMaxTimeReport(report, input.input.reportDirectory) };
}

function snapshotsFromInventory(inventory: ExperimentInventory, seasonId: string | null): ExperimentSnapshot[] {
  if (!seasonId) {
    return [];
  }
  const usable = uniquePages(inventory.pages.filter((page) => page.seasonId === seasonId));
  const snapshots: ExperimentSnapshot[] = [];
  for (const label of ["A", "B"] as const) {
    const group = usable.filter((page) => page.label === label);
    if (group.length === 0) {
      continue;
    }
    const first = group[0];
    if (!first || group.some((page) => page.requestedCutoff !== first.requestedCutoff || page.maxTimeParameter !== first.maxTimeParameter)) {
      continue;
    }
    const fetchedAt = group.map((page) => page.fetchedAt).sort();
    snapshots.push(
      snapshotFromLeaguePlayersPages({
        label,
        requestedCutoff: first.requestedCutoff,
        maxTimeParameter: first.maxTimeParameter,
        fetchedAt: fetchedAt.at(-1) ?? first.fetchedAt,
        firstObservedAt: fetchedAt[0] ?? first.fetchedAt,
        pages: group.map((page) => ({ requestedPage: page.page, page: page.payload as ProviderPlayerPage })),
      }),
    );
  }
  return snapshots;
}

function uniquePages(pages: StoredExperimentPage[]): StoredExperimentPage[] {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const key = `${page.label}:${page.page}:${page.maxTimeParameter}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return pages.filter((page) => counts.get(`${page.label}:${page.page}:${page.maxTimeParameter}`) === 1);
}

function pageIsStored(inventory: ExperimentInventory, request: PlannedPageRequest): boolean {
  return inventory.pages.some(
    (page) =>
      page.seasonId === request.seasonId &&
      page.label === request.label &&
      page.page === request.page &&
      page.maxTimeParameter === request.maxTimeParameter,
  );
}

function summarizeRequest(request: PlannedPageRequest): ExecutionSummary["pagesRequested"][number] {
  return {
    label: request.label,
    page: request.page,
    seasonId: request.seasonId,
    maxTimeParameter: request.maxTimeParameter,
  };
}

function executionSummary(input: Omit<ExecutionSummary, "refreshCompletedPages">): ExecutionSummary {
  return { ...input, refreshCompletedPages: false };
}
