import { mkdir, writeFile } from "node:fs/promises";
import { sha256 } from "../normalize.js";
import {
  assertCompletionBudget,
  ExperimentBudgetError,
  type AllowListedLeaguePlayersTransport,
  type CompletionBudget,
} from "./budget.js";
import { loadExperimentInventory, type ExperimentInventoryExpectations } from "./inventory.js";
import { pageRequestKey } from "./pagination-plan.js";
import { snapshotFromLeaguePlayersPage, type ProviderPlayerPage } from "./parse.js";
import { preserveExperimentResponse } from "./preserve.js";
import {
  buildHistoricalSeasonPlan,
  directoriesAreSeparate,
  renderHistoricalSeasonPlan,
  type HistoricalExecutionAccount,
  type HistoricalPlanPhaseSnapshot,
  type HistoricalRequestAccounting,
  type HistoricalSeasonPlan,
} from "./historical-plan.js";
import type { MatchLevelEvidence } from "./historical-evidence.js";
import { HISTORICAL_COMPLETION_CEILING, HISTORICAL_PAGE_ONE_CEILING, type ExperimentScope } from "./scope.js";
import type { SeasonFixture, SeasonResolution } from "./types.js";
import type { ExperimentInventory } from "./inventory.js";

export interface HistoricalSeasonRun {
  plan: HistoricalSeasonPlan;
  providerRequests: number;
  httpRequests: number;
  productionWrites: {
    playerSeasonStatistics: 0;
    provenanceReclassifications: 0;
    timestampRewrites: 0;
    prospectivePredictions: 0;
  };
}

export async function runHistoricalSeasonExperiment(input: {
  execute: boolean;
  authorizeHistorical?: boolean;
  completePages?: boolean;
  successfulRequestBudget?: number;
  scope: ExperimentScope;
  database: SeasonResolution;
  manifestProviderSeasonId: string | null;
  fixtures: SeasonFixture[];
  evidence: MatchLevelEvidence;
  inventory?: ExperimentInventory;
  reportDirectory: string;
  experimentDirectory: string;
  protectedExperimentDirectory: string;
  observedResponseBytes: number;
  observedResponseFiles: number;
  illustrativePlayersPerSeason: number;
  transport?: AllowListedLeaguePlayersTransport;
  createTransport?: (budget: CompletionBudget) => AllowListedLeaguePlayersTransport;
  now?: () => Date;
}): Promise<HistoricalSeasonRun> {
  if (!directoriesAreSeparate(input.experimentDirectory, input.protectedExperimentDirectory)) {
    throw new ExperimentBudgetError("The historical experiment must not use the 2026/2027 experiment directory. No provider request was sent.");
  }
  const expectations: ExperimentInventoryExpectations = { cutoffA: input.scope.cutoffA, cutoffB: input.scope.cutoffB };
  let inventory = input.inventory ?? (await loadExperimentInventory(input.experimentDirectory, expectations));
  let plan = buildHistoricalSeasonPlan({ ...input, inventory, applyBudgetAuthorization: true });
  const preExecutionPlan: HistoricalPlanPhaseSnapshot = plan.phases.preExecutionPlan;
  const preExecutionRequestsRequired = plan.requestAccounting.preExecutionRequestsRequired;
  const plannedBeforeExecution = input.completePages === true ? plan.completion.missingPages : plan.plannedPageOneRequests;
  const validatedBefore = new Set(plan.cachedResponses.map((page) => pageKey(page)));
  let providerRequests = 0;
  let httpRequests = 0;
  if (input.execute) {
    if (input.authorizeHistorical !== true) {
      throw new ExperimentBudgetError("Historical execution requires --authorize-historical. No provider request was sent.");
    }
    if (plan.executionBlocked) {
      throw new ExperimentBudgetError(plan.blockedReason ?? "The historical plan is blocked. No provider request was sent.");
    }
    const toFetch = input.completePages === true ? plan.completion.missingPages : plan.plannedPageOneRequests;
    if (input.completePages === true) {
      if (
        toFetch.some((request) => request.page < 2 || request.page > HISTORICAL_COMPLETION_CEILING.maxPagesPerCutoff) ||
        toFetch.length > HISTORICAL_COMPLETION_CEILING.successfulRequests
      ) {
        throw new ExperimentBudgetError(
          "Historical completion fetches only pages discovered from a cached page-1 pager, inside the completion ceiling. No provider request was sent.",
        );
      }
      if (input.successfulRequestBudget !== toFetch.length) {
        throw new ExperimentBudgetError(
          `The historical completion plan needs ${toFetch.length} successful requests and the configured budget is ${input.successfulRequestBudget ?? "missing"}. No provider request was sent.`,
        );
      }
    } else {
      if (toFetch.some((request) => request.page !== 1) || toFetch.length > HISTORICAL_PAGE_ONE_CEILING.successfulRequests) {
        throw new ExperimentBudgetError("The historical command fetches missing page 1 only. No provider request was sent.");
      }
      if (input.successfulRequestBudget !== toFetch.length) {
        throw new ExperimentBudgetError(
          `The historical page-1 plan needs ${toFetch.length} successful requests and the configured budget is ${input.successfulRequestBudget ?? "missing"}. No provider request was sent.`,
        );
      }
    }
    if (toFetch.length > 0) {
      const budget: CompletionBudget = {
        successfulRequestCap: toFetch.length,
        maxAttemptsPerRequest: 2,
        httpRequestCap: toFetch.length * 2,
        refreshCompletedPages: false,
        allowedRequests: toFetch.map((request) => ({ seasonId: request.seasonId, page: request.page, maxTime: request.maxTime })),
      };
      assertCompletionBudget(budget, toFetch.length);
      const transport = input.transport ?? input.createTransport?.(budget);
      if (!transport || transport.mode !== "allow-list") {
        throw new ExperimentBudgetError("Historical pages require the allow-listed transport. No provider request was sent.");
      }
      const started = transport.attemptsUsed();
      const seasonId = plan.season.status === "FOUND" ? plan.season.season.providerSeasonId : null;
      try {
        for (const request of toFetch) {
          if (!seasonId || request.seasonId !== seasonId || !transport.budget.allowedRequests.some((candidate) => pageRequestKey(candidate) === pageRequestKey(request))) {
            throw new ExperimentBudgetError("A historical request left the allow-list. No further provider request was sent.");
          }
          if (inventory.pages.some((page) => page.seasonId === request.seasonId && page.label === request.label && page.page === request.page && page.maxTimeParameter === request.maxTimeParameter)) {
            continue;
          }
          const body = await transport.leaguePlayers({
            seasonId: request.seasonId,
            page: request.page,
            maxTime: request.maxTime,
            includeStats: true,
          });
          const fetchedAt = (input.now ?? (() => new Date()))().toISOString();
          const snapshot = snapshotFromLeaguePlayersPage({
            label: request.label,
            requestedCutoff: request.requestedCutoff,
            maxTimeParameter: request.maxTimeParameter,
            fetchedAt,
            page: body as ProviderPlayerPage,
          });
          await preserveExperimentResponse(input.experimentDirectory, {
            provider: "footystats",
            seasonId: request.seasonId,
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
              season_id: request.seasonId,
              page: request.page,
              include: "stats",
              max_time: request.maxTimeParameter,
            },
            pagination: snapshot.pagination,
            productionTablesWritten: false,
          });
          providerRequests += 1;
        }
        httpRequests = transport.attemptsUsed() - started;
      } catch (error) {
        httpRequests = transport.attemptsUsed() - started;
        if (providerRequests > 0 || httpRequests > 0) {
          inventory = await loadExperimentInventory(input.experimentDirectory, expectations);
          const observed = buildHistoricalSeasonPlan({ ...input, inventory, applyBudgetAuthorization: false });
          const savedThisRun = observed.cachedResponses.filter((page) => !validatedBefore.has(pageKey(page))).length;
          const missingPages = input.completePages === true ? observed.completion.missingPages.length : observed.plannedPageOneRequests.length;
          const reason = error instanceof Error ? error.message : "The provider request failed.";
          const message = partialExecutionFailure({
            providerRequests,
            httpRequests,
            responsesSaved: savedThisRun,
            missingPages,
            reason,
          });
          plan = applyExecutionOutcome({
            plan: observed,
            providerRequests,
            httpRequests,
            plannedBeforeExecution,
            preExecutionPlan,
            preExecutionRequestsRequired,
            configuredSuccessfulRequestBudget: input.successfulRequestBudget ?? null,
            validatedBefore,
            responsesRejectedByValidation: inventory.files.filter((file) => file.problems.length > 0).length,
            executionBlocked: true,
            blockedReason: message,
          });
          await writeHistoricalPlan(plan, input.reportDirectory);
          throw new ExperimentBudgetError(message);
        }
        throw error;
      }
      inventory = await loadExperimentInventory(input.experimentDirectory, expectations);
      plan = buildHistoricalSeasonPlan({ ...input, inventory, applyBudgetAuthorization: false });
    }
    const outcome = postExecutionBlocked(plan, input.completePages === true, providerRequests, httpRequests);
    plan = applyExecutionOutcome({
      plan,
      providerRequests,
      httpRequests,
      plannedBeforeExecution,
      preExecutionPlan,
      preExecutionRequestsRequired,
      configuredSuccessfulRequestBudget: input.successfulRequestBudget ?? null,
      validatedBefore,
      responsesRejectedByValidation: inventory.files.filter((file) => file.problems.length > 0).length,
      executionBlocked: outcome.executionBlocked,
      blockedReason: outcome.blockedReason,
    });
  }
  await writeHistoricalPlan(plan, input.reportDirectory);
  return {
    plan,
    providerRequests,
    httpRequests,
    productionWrites: { playerSeasonStatistics: 0, provenanceReclassifications: 0, timestampRewrites: 0, prospectivePredictions: 0 },
  };
}

export function historicalExecutionExitCode(input: { execute: boolean; executionBlocked: boolean }): 0 | 2 {
  return input.execute && input.executionBlocked ? 2 : 0;
}

function postExecutionBlocked(
  plan: HistoricalSeasonPlan,
  completePages: boolean,
  providerRequests: number,
  httpRequests: number,
): { executionBlocked: boolean; blockedReason: string | null } {
  if (plan.executionBlocked) {
    return { executionBlocked: true, blockedReason: acknowledgeSentRequests(plan.blockedReason, providerRequests) };
  }
  if (completePages && plan.completion.experimentPagination !== "COMPLETE") {
    return {
      executionBlocked: true,
      blockedReason: `Pages are still missing after execution. Successful requests sent: ${providerRequests}. HTTP attempts: ${httpRequests}. Responses saved this run: ${providerRequests}. Pages still missing: ${plan.completion.missingPages.length}.`,
    };
  }
  return { executionBlocked: false, blockedReason: null };
}

function applyExecutionOutcome(input: {
  plan: HistoricalSeasonPlan;
  providerRequests: number;
  httpRequests: number;
  plannedBeforeExecution: HistoricalSeasonPlan["execution"]["plannedBeforeExecution"];
  preExecutionPlan: HistoricalPlanPhaseSnapshot;
  preExecutionRequestsRequired: number;
  configuredSuccessfulRequestBudget: number | null;
  validatedBefore: Set<string>;
  responsesRejectedByValidation: number;
  executionBlocked: boolean;
  blockedReason: string | null;
}): HistoricalSeasonPlan {
  const reusedFromCache = input.plan.cachedResponses.filter((page) => input.validatedBefore.has(pageKey(page)));
  const validatedThisRun = input.plan.cachedResponses.filter((page) => !input.validatedBefore.has(pageKey(page)));
  const remainingRequestsRequired = input.plan.completion.requested
    ? input.plan.completion.newSuccessfulRequestsRequired
    : input.plan.plannedPageOneRequests.length;
  const postExecutionPagination = input.plan.completion.requested
    ? input.plan.completion.experimentPagination
    : input.plan.plannedPageOneRequests.length === 0
      ? "COMPLETE"
      : "INCOMPLETE";
  const requestAccounting: HistoricalRequestAccounting = {
    preExecutionRequestsRequired: input.preExecutionRequestsRequired,
    configuredSuccessfulRequestBudget: input.configuredSuccessfulRequestBudget,
    configuredHttpAttemptBudget: input.configuredSuccessfulRequestBudget === null ? null : input.configuredSuccessfulRequestBudget * 2,
    requestsExecuted: input.providerRequests,
    httpAttemptsConsumed: input.httpRequests,
    remainingRequestsRequired,
    postExecutionPagination,
  };
  return {
    ...input.plan,
    dryRun: input.providerRequests === 0,
    executed: input.providerRequests > 0,
    providerRequests: input.providerRequests,
    httpRequests: input.httpRequests,
    executionAuthorized: true,
    executionSucceeded: !input.executionBlocked,
    executionBlocked: input.executionBlocked,
    blockedReason: input.blockedReason,
    requestAccounting,
    execution: executionAccount({
      plannedBeforeExecution: input.plannedBeforeExecution,
      requestsExecuted: input.providerRequests,
      httpRequests: input.httpRequests,
      responsesSavedThisRun: input.providerRequests,
      responsesValidated: input.plan.cachedResponses.length,
      responsesReusedFromCache: reusedFromCache.length,
      responsesRejectedByValidation: input.responsesRejectedByValidation,
      requestsRequiredForPageOneCompletion: input.plan.plannedPageOneRequests.length,
      requestsRequiredForDiscoveredPages: input.plan.pagination.missingPages.length,
    }),
    phases: {
      preExecutionPlan: input.preExecutionPlan,
      executionSummary: {
        requestsExecuted: input.providerRequests,
        httpRequests: input.httpRequests,
        responsesSavedThisRun: input.providerRequests,
        responsesValidated: validatedThisRun.length,
        responsesReusedFromCache: reusedFromCache.length,
        responsesRejectedByValidation: input.responsesRejectedByValidation,
      },
      postExecutionState: {
        missingPages: input.plan.completion.missingPages,
        cachedResponses: input.plan.cachedResponses.length,
        newSuccessfulRequestsRequired: input.plan.completion.newSuccessfulRequestsRequired,
        experimentPagination: input.plan.completion.experimentPagination,
      },
    },
  };
}

function partialExecutionFailure(input: {
  providerRequests: number;
  httpRequests: number;
  responsesSaved: number;
  missingPages: number;
  reason: string;
}): string {
  const reason = acknowledgeSentRequests(input.reason, input.providerRequests) ?? input.reason;
  return `Historical execution stopped after sending provider requests. Successful requests: ${input.providerRequests}. HTTP attempts: ${input.httpRequests}. Responses saved this run: ${input.responsesSaved}. Pages still missing: ${input.missingPages}. ${reason}`;
}

function acknowledgeSentRequests(reason: string | null, providerRequests: number): string | null {
  if (!reason || providerRequests === 0) {
    return reason;
  }
  return reason.replaceAll("No provider request was sent.", "Provider requests were already sent.");
}

function pageKey(page: { seasonId: string; label: string; page: number; maxTimeParameter: string }): string {
  return `${page.seasonId}:${page.label}:${page.page}:${page.maxTimeParameter}`;
}

function executionAccount(account: Omit<HistoricalExecutionAccount, "invalidResponsesCountedAsCached">): HistoricalExecutionAccount {
  return { ...account, invalidResponsesCountedAsCached: 0 };
}

async function writeHistoricalPlan(plan: HistoricalSeasonPlan, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(plan.output.reportJson, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  await writeFile(plan.output.reportMarkdown, renderHistoricalSeasonPlan(plan), "utf8");
}
