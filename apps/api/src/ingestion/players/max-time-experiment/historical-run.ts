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
  type HistoricalSeasonPlan,
} from "./historical-plan.js";
import type { MatchLevelEvidence } from "./historical-evidence.js";
import { HISTORICAL_PAGE_ONE_CEILING, type ExperimentScope } from "./scope.js";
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
  let plan = buildHistoricalSeasonPlan({ ...input, inventory });
  const plannedBeforeExecution = plan.plannedPageOneRequests;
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
    const toFetch = plan.plannedPageOneRequests;
    if (toFetch.some((request) => request.page !== 1) || toFetch.length > HISTORICAL_PAGE_ONE_CEILING.successfulRequests) {
      throw new ExperimentBudgetError("The historical command fetches missing page 1 only. No provider request was sent.");
    }
    if (input.successfulRequestBudget !== toFetch.length) {
      throw new ExperimentBudgetError(
        `The historical page-1 plan needs ${toFetch.length} successful requests and the configured budget is ${input.successfulRequestBudget ?? "missing"}. No provider request was sent.`,
      );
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
      for (const request of toFetch) {
        if (!seasonId || request.seasonId !== seasonId || !transport.budget.allowedRequests.some((candidate) => pageRequestKey(candidate) === pageRequestKey(request))) {
          throw new ExperimentBudgetError("A historical request left the page-1 allow-list. No further provider request was sent.");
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
      inventory = await loadExperimentInventory(input.experimentDirectory, expectations);
      plan = buildHistoricalSeasonPlan({ ...input, inventory });
    }
    plan = {
      ...plan,
      dryRun: providerRequests === 0,
      executed: providerRequests > 0,
      providerRequests,
      httpRequests,
      executionAuthorized: true,
      execution: executionAccount({
        plannedBeforeExecution,
        requestsExecuted: providerRequests,
        httpRequests,
        responsesSavedThisRun: providerRequests,
        responsesValidated: plan.cachedResponses.length,
        responsesReusedFromCache: plan.cachedResponses.filter((page) => validatedBefore.has(pageKey(page))).length,
        responsesRejectedByValidation: inventory.files.filter((file) => file.problems.length > 0).length,
        requestsRequiredForPageOneCompletion: plan.plannedPageOneRequests.length,
        requestsRequiredForDiscoveredPages: plan.pagination.missingPages.length,
      }),
    };
  }
  await writeHistoricalPlan(plan, input.reportDirectory);
  return {
    plan,
    providerRequests,
    httpRequests,
    productionWrites: { playerSeasonStatistics: 0, provenanceReclassifications: 0, timestampRewrites: 0, prospectivePredictions: 0 },
  };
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
