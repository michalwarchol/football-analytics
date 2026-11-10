import { ProviderRequestError, FootyStatsClient, type FootyStatsPage } from "../../footystats/client.js";

/**
 * Two successful league-players snapshots, page 1 only.
 * FootyStatsClient.maxRetries is the attempt ceiling, so two attempts per snapshot
 * reserve the initial request and one retry. 2 snapshots × 2 attempts = 4 HTTP calls.
 */
export const MAX_TIME_EXPERIMENT_BUDGET = {
  successfulSnapshotCap: 2,
  maxAttemptsPerSnapshot: 2,
  httpRequestCap: 4,
  page: 1 as const,
  automaticHistoricalPages: false,
};

export type ExperimentBudget = {
  successfulSnapshotCap: number;
  maxAttemptsPerSnapshot: number;
  httpRequestCap: number;
  page: 1;
  automaticHistoricalPages: boolean;
};

export class ExperimentBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExperimentBudgetError";
  }
}

export function stockClientEnforcesHttpBudget(): false {
  return false;
}

export function assertExactExperimentBudget(budget: ExperimentBudget): void {
  const expected = MAX_TIME_EXPERIMENT_BUDGET;
  const retriesAccounted = budget.successfulSnapshotCap * budget.maxAttemptsPerSnapshot === budget.httpRequestCap;
  const matches =
    budget.successfulSnapshotCap === expected.successfulSnapshotCap &&
    budget.maxAttemptsPerSnapshot === expected.maxAttemptsPerSnapshot &&
    budget.httpRequestCap === expected.httpRequestCap &&
    budget.page === 1 &&
    budget.automaticHistoricalPages === false &&
    retriesAccounted;
  if (!matches) {
    throw new ExperimentBudgetError(
      `The experiment budget must stay at ${expected.successfulSnapshotCap} successful page-1 snapshots and ${expected.httpRequestCap} HTTP requests, including ${expected.maxAttemptsPerSnapshot} attempts per snapshot. A larger cap was refused before any provider request.`,
    );
  }
}

export interface BudgetedLeaguePlayersTransport {
  enforcesHttpBudget: true;
  budget: ExperimentBudget;
  attemptsUsed(): number;
  successfulSnapshots(): number;
  leaguePlayers(input: { seasonId: string; page: number; maxTime: number; includeStats: boolean }): Promise<FootyStatsPage>;
}

export interface UnbudgetedTransport {
  enforcesHttpBudget: false;
}

export function assertTransportEnforcesBudget(
  transport: { enforcesHttpBudget?: boolean } | undefined,
): asserts transport is BudgetedLeaguePlayersTransport {
  if (!transport || transport.enforcesHttpBudget !== true) {
    throw new ExperimentBudgetError(
      "The existing FootyStats client cannot enforce this HTTP budget. It retries inside requestJson and has no shared cap across league-players calls. Execution stopped before any provider request.",
    );
  }
  assertExactExperimentBudget((transport as BudgetedLeaguePlayersTransport).budget);
}

class HttpBudgetGate {
  used = 0;

  constructor(private readonly cap: number) {}

  reserve(): void {
    if (this.used >= this.cap) {
      throw new ProviderRequestError(
        `HTTP request cap ${this.cap} reached. The next attempt was not sent.`,
        400,
        this.used,
      );
    }
    this.used += 1;
  }
}

export interface CompletionBudget {
  successfulRequestCap: number;
  maxAttemptsPerRequest: 2;
  httpRequestCap: number;
  refreshCompletedPages: false;
  allowedRequests: Array<{ seasonId: string; page: number; maxTime: number }>;
}

export interface AllowListedLeaguePlayersTransport {
  enforcesHttpBudget: true;
  mode: "allow-list";
  budget: CompletionBudget;
  attemptsUsed(): number;
  successfulSnapshots(): number;
  leaguePlayers(input: { seasonId: string; page: number; maxTime: number; includeStats: boolean }): Promise<FootyStatsPage>;
}

export function assertCompletionBudget(budget: CompletionBudget, plannedRequests: number): void {
  if (budget.refreshCompletedPages !== false) {
    throw new ExperimentBudgetError("Completed experimental pages are not refreshed. No provider request was sent.");
  }
  if (budget.maxAttemptsPerRequest !== 2) {
    throw new ExperimentBudgetError("Each planned page keeps 2 HTTP attempts, including one retry. No provider request was sent.");
  }
  if (!Number.isInteger(budget.successfulRequestCap) || budget.successfulRequestCap < 0) {
    throw new ExperimentBudgetError("The request budget must be a non-negative integer. No provider request was sent.");
  }
  if (budget.httpRequestCap !== budget.successfulRequestCap * budget.maxAttemptsPerRequest) {
    throw new ExperimentBudgetError("The HTTP cap does not include every retry. No provider request was sent.");
  }
  if (plannedRequests > budget.successfulRequestCap) {
    throw new ExperimentBudgetError(
      `The plan needs ${plannedRequests} successful requests and the configured budget is ${budget.successfulRequestCap}. No provider request was sent.`,
    );
  }
  if (budget.allowedRequests.length > budget.successfulRequestCap) {
    throw new ExperimentBudgetError("The allow-list is larger than the configured budget. No provider request was sent.");
  }
  const keys = budget.allowedRequests.map((request) => `${request.seasonId}:${request.page}:${request.maxTime}`);
  if (new Set(keys).size !== keys.length) {
    throw new ExperimentBudgetError("The allow-list repeats a page. No provider request was sent.");
  }
}

export function createBudgetedExperimentFetch(input: {
  apiKey: string;
  baseUrl?: string;
  budget: CompletionBudget;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
}): AllowListedLeaguePlayersTransport {
  assertCompletionBudget(input.budget, input.budget.allowedRequests.length);
  const budget = input.budget;
  const allowed = new Set(budget.allowedRequests.map((request) => `${request.seasonId}:${request.page}:${request.maxTime}`));
  const gate = new HttpBudgetGate(budget.httpRequestCap);
  let successes = 0;
  const client = new FootyStatsClient({
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    maxRetries: budget.maxAttemptsPerRequest,
    minIntervalMs: input.minIntervalMs ?? 350,
    maxConcurrency: 1,
    timeoutMs: 20_000,
    fetchImpl: async (url, init) => {
      gate.reserve();
      return (input.fetchImpl ?? fetch)(url, init);
    },
    sleepImpl: input.sleepImpl,
  });
  return {
    enforcesHttpBudget: true,
    mode: "allow-list",
    budget,
    attemptsUsed: () => gate.used,
    successfulSnapshots: () => successes,
    async leaguePlayers(request) {
      const key = `${request.seasonId}:${request.page}:${request.maxTime}`;
      if (!request.includeStats || !allowed.has(key)) {
        throw new ExperimentBudgetError(
          "The request is outside the Premier League page allow-list. No further provider request was sent.",
        );
      }
      if (successes >= budget.successfulRequestCap || gate.used >= budget.httpRequestCap) {
        throw new ExperimentBudgetError("The configured request budget is exhausted. No further provider request was sent.");
      }
      const body = await client.leaguePlayers({
        seasonId: request.seasonId,
        page: request.page,
        maxTime: request.maxTime,
        includeStats: true,
      });
      successes += 1;
      return body;
    },
  };
}

export function createBudgetedLeaguePlayersFetch(input: {
  apiKey: string;
  baseUrl?: string;
  budget?: ExperimentBudget;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
}): BudgetedLeaguePlayersTransport {
  const budget = input.budget ?? MAX_TIME_EXPERIMENT_BUDGET;
  assertExactExperimentBudget(budget);
  const gate = new HttpBudgetGate(budget.httpRequestCap);
  let successes = 0;
  const client = new FootyStatsClient({
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    maxRetries: budget.maxAttemptsPerSnapshot,
    minIntervalMs: input.minIntervalMs ?? 350,
    maxConcurrency: 1,
    timeoutMs: 20_000,
    fetchImpl: async (url, init) => {
      gate.reserve();
      return (input.fetchImpl ?? fetch)(url, init);
    },
    sleepImpl: input.sleepImpl,
  });
  return {
    enforcesHttpBudget: true,
    budget,
    attemptsUsed: () => gate.used,
    successfulSnapshots: () => successes,
    async leaguePlayers(request) {
      if (request.page !== budget.page) {
        throw new ExperimentBudgetError("This experiment fetches page 1 only. The extra page was not requested.");
      }
      if (successes >= budget.successfulSnapshotCap) {
        throw new ExperimentBudgetError(
          `Successful snapshot cap of ${budget.successfulSnapshotCap} was reached. No further provider request was sent.`,
        );
      }
      if (gate.used >= budget.httpRequestCap) {
        throw new ExperimentBudgetError(
          `HTTP request cap of ${budget.httpRequestCap} was reached. No further provider request was sent.`,
        );
      }
      const body = await client.leaguePlayers({
        seasonId: request.seasonId,
        page: request.page,
        maxTime: request.maxTime,
        includeStats: request.includeStats,
      });
      successes += 1;
      return body;
    },
  };
}
