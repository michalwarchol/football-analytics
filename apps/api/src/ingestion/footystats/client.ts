import { z } from "zod";
import type { IngestionLogger } from "../types.js";

const pagerSchema = z
  .object({
    current_page: z.number(),
    max_page: z.number(),
    results_per_page: z.number().optional(),
    total_results: z.number().optional(),
  })
  .passthrough();

const pageSchema = z
  .object({
    success: z.boolean(),
    pager: pagerSchema.optional(),
    data: z.array(z.unknown()),
    message: z.string().optional(),
    metadata: z
      .object({
        request_remaining: z.union([z.string(), z.number()]).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type FootyStatsPage = z.infer<typeof pageSchema>;

export interface FootyStatsFetchResult {
  matches: unknown[];
  pages: number;
  fetchedAt: string;
  pagesExpected: number | null;
  providerTotalResults: number | null;
}

export class ProviderRequestError extends Error {
  readonly provider = "footystats";

  constructor(
    message: string,
    readonly status: number | undefined,
    readonly attempt: number,
  ) {
    super(message);
    this.name = "ProviderRequestError";
  }
}

export interface FootyStatsClientOptions {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  maxRetries?: number;
  minIntervalMs?: number;
  maxConcurrency?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  logger?: IngestionLogger;
}

const PAGE_SAFETY_CAP = 100;

export class FootyStatsClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly minIntervalMs: number;
  private readonly maxConcurrency: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly nowImpl: () => number;
  private readonly logger: IngestionLogger | undefined;
  private nextRequestAt = 0;
  private rateChain: Promise<void> = Promise.resolve();
  private inFlight = 0;
  private concurrencyWaiters: Array<() => void> = [];

  constructor(options: FootyStatsClientOptions) {
    if (!options.apiKey.trim()) {
      throw new ProviderRequestError("FootyStats API key is empty", undefined, 0);
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? "https://api.football-data-api.com").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.minIntervalMs = options.minIntervalMs ?? 350;
    this.maxConcurrency = options.maxConcurrency ?? 1;
    if (!Number.isInteger(this.maxConcurrency) || this.maxConcurrency < 1) {
      throw new ProviderRequestError("FootyStats maxConcurrency must be a positive integer", undefined, 0);
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleepImpl = options.sleepImpl ?? sleep;
    this.nowImpl = options.nowImpl ?? Date.now;
    this.logger = options.logger;
  }

  async fetchSeasonMatches(seasonId: string, maxPerPage = 1000): Promise<FootyStatsFetchResult> {
    const matches: unknown[] = [];
    let page = 1;
    let pagesFetched = 0;
    let pagesExpected: number | null = null;
    let providerTotalResults: number | null = null;
    const fetchedAt = new Date().toISOString();

    while (page <= PAGE_SAFETY_CAP) {
      const body = await this.leagueMatches({ seasonId, page, maxPerPage });
      pagesFetched += 1;
      matches.push(...body.data);
      const maxPage = body.pager?.max_page ?? 1;
      pagesExpected = maxPage;
      if (body.pager?.total_results !== undefined) {
        providerTotalResults = body.pager.total_results;
      }
      if (page >= maxPage || body.data.length === 0) {
        break;
      }
      if (page === PAGE_SAFETY_CAP && maxPage > page) {
        throw new ProviderRequestError(
          `FootyStats pagination stopped at the safety cap of ${PAGE_SAFETY_CAP} pages while max_page was ${maxPage}`,
          200,
          1,
        );
      }
      page += 1;
    }

    return { matches, pages: pagesFetched, fetchedAt, pagesExpected, providerTotalResults };
  }

  async fetchLeagueList(): Promise<FootyStatsFetchResult> {
    const matches: unknown[] = [];
    let page = 1;
    let pagesFetched = 0;
    let pagesExpected: number | null = null;
    let providerTotalResults: number | null = null;
    const fetchedAt = new Date().toISOString();

    while (page <= PAGE_SAFETY_CAP) {
      const body = await this.leagueList({ page });
      pagesFetched += 1;
      matches.push(...body.data);
      const maxPage = body.pager?.max_page ?? 1;
      pagesExpected = maxPage;
      if (body.pager?.total_results !== undefined) {
        providerTotalResults = body.pager.total_results;
      }
      if (page >= maxPage || body.data.length === 0) {
        break;
      }
      if (page === PAGE_SAFETY_CAP && maxPage > page) {
        throw new ProviderRequestError(
          `FootyStats league-list stopped at the safety cap of ${PAGE_SAFETY_CAP} pages while max_page was ${maxPage}`,
          200,
          1,
        );
      }
      page += 1;
    }

    return { matches, pages: pagesFetched, fetchedAt, pagesExpected, providerTotalResults };
  }

  async leagueMatches(input: {
    seasonId: string;
    page?: number;
    maxPerPage?: number;
  }): Promise<FootyStatsPage> {
    const url = new URL("/league-matches", `${this.baseUrl}/`);
    url.searchParams.set("key", this.apiKey);
    url.searchParams.set("season_id", input.seasonId);
    if (input.page !== undefined) {
      url.searchParams.set("page", String(input.page));
    }
    if (input.maxPerPage !== undefined) {
      url.searchParams.set("max_per_page", String(input.maxPerPage));
    }
    return this.readPage(url, "league-matches");
  }

  async leaguePlayers(input: {
    seasonId: string;
    page?: number;
    maxTime?: number;
    includeStats?: boolean;
  }): Promise<FootyStatsPage> {
    const url = new URL("/league-players", `${this.baseUrl}/`);
    url.searchParams.set("key", this.apiKey);
    url.searchParams.set("season_id", input.seasonId);
    if (input.page !== undefined) {
      url.searchParams.set("page", String(input.page));
    }
    if (input.maxTime !== undefined) {
      url.searchParams.set("max_time", String(input.maxTime));
    }
    if (input.includeStats) {
      url.searchParams.set("include", "stats");
    }
    return this.readPage(url, "league-players");
  }

  async playerStats(input: { playerId: string }): Promise<FootyStatsPage> {
    const url = new URL("/player-stats", `${this.baseUrl}/`);
    url.searchParams.set("key", this.apiKey);
    url.searchParams.set("player_id", input.playerId);
    return this.readPage(url, "player-stats");
  }

  /**
   * Match-detail lineups are not requested unless the caller supplies a path.
   * The reviewed documentation did not confirm a single path string offline.
   */
  async fetchMatchDetails(input: { path: string; matchId: string; lineups: boolean; bench: boolean }): Promise<{
    payload: unknown;
    fetchedAt: string;
  }> {
    if (!input.path.startsWith("/")) {
      throw new ProviderRequestError("Match details path must start with /", undefined, 0);
    }
    const url = new URL(input.path, `${this.baseUrl}/`);
    url.searchParams.set("key", this.apiKey);
    url.searchParams.set("match_id", input.matchId);
    if (input.lineups) {
      url.searchParams.set("lineups", "true");
    }
    if (input.bench) {
      url.searchParams.set("bench", "true");
    }
    const payload = await this.requestJson(url);
    return { payload, fetchedAt: new Date().toISOString() };
  }

  async leagueList(input: { page?: number } = {}): Promise<FootyStatsPage> {
    const url = new URL("/league-list", `${this.baseUrl}/`);
    url.searchParams.set("key", this.apiKey);
    if (input.page !== undefined) {
      url.searchParams.set("page", String(input.page));
    }
    return this.readPage(url, "league-list");
  }

  private async readPage(url: URL, endpoint: string): Promise<FootyStatsPage> {
    const payload = await this.requestJson(url);
    const parsed = pageSchema.safeParse(payload);
    if (!parsed.success) {
      throw new ProviderRequestError(
        `FootyStats response did not match the documented ${endpoint} envelope: ${parsed.error.issues
          .map((issue) => issue.message)
          .join("; ")}`,
        200,
        1,
      );
    }
    if (!parsed.data.success) {
      throw new ProviderRequestError(
        redactSecrets(parsed.data.message ?? `FootyStats reported an unsuccessful ${endpoint} response`),
        200,
        1,
      );
    }
    const remaining = parsed.data.metadata?.request_remaining;
    if (remaining !== undefined && Number(remaining) <= 0) {
      this.logger?.info("FootyStats request budget is exhausted", { requestRemaining: remaining, endpoint });
    }
    return parsed.data;
  }

  private async requestJson(url: URL): Promise<unknown> {
    await this.acquireConcurrency();
    try {
      let lastError: Error | undefined;
      for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
        await this.waitForSlot();
        try {
          const response = await this.fetchImpl(url, {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(this.timeoutMs),
          });
          if (response.status === 429 || response.status >= 500) {
            if (response.status === 429) {
              this.logger?.info("FootyStats returned HTTP 429", { attempt, retry: attempt < this.maxRetries });
            }
            const body = redactSecrets(await safeText(response));
            lastError = new ProviderRequestError(
              `FootyStats temporary failure (${response.status}): ${body.slice(0, 300)}`,
              response.status,
              attempt,
            );
            if (attempt === this.maxRetries) {
              throw lastError;
            }
            await this.sleepImpl(retryDelayMs(response, attempt, this.nowImpl));
            continue;
          }
          if (!response.ok) {
            const body = redactSecrets(await safeText(response));
            throw new ProviderRequestError(
              `FootyStats request failed (${response.status}): ${body.slice(0, 300)}`,
              response.status,
              attempt,
            );
          }
          try {
            return await response.json();
          } catch {
            throw new ProviderRequestError("FootyStats response was not valid JSON", response.status, attempt);
          }
        } catch (error) {
          if (error instanceof ProviderRequestError && isTerminalStatus(error.status)) {
            throw error;
          }
          lastError = error instanceof Error ? error : new Error(String(error));
          if (attempt === this.maxRetries) {
            throw lastError instanceof ProviderRequestError
              ? lastError
              : new ProviderRequestError(redactSecrets(lastError.message), undefined, attempt);
          }
          await this.sleepImpl(backoffMs(attempt));
        }
      }
      throw lastError ?? new ProviderRequestError("FootyStats request failed", undefined, this.maxRetries);
    } finally {
      this.releaseConcurrency();
    }
  }

  private async acquireConcurrency(): Promise<void> {
    if (this.inFlight >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.concurrencyWaiters.push(resolve);
      });
    }
    this.inFlight += 1;
  }

  private releaseConcurrency(): void {
    this.inFlight -= 1;
    const next = this.concurrencyWaiters.shift();
    next?.();
  }

  private async waitForSlot(): Promise<void> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.rateChain;
    this.rateChain = gate;
    await previous;
    try {
      const now = this.nowImpl();
      const delay = Math.max(0, this.nextRequestAt - now);
      this.nextRequestAt = Math.max(this.nextRequestAt, now) + this.minIntervalMs;
      if (delay > 0) {
        await this.sleepImpl(delay);
      }
    } finally {
      release();
    }
  }
}

export function redactSecrets(value: string): string {
  return value.replace(/([?&]key=)[^&\s]+/gi, "$1[redacted]");
}

export function isAuthenticationStatus(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

function isTerminalStatus(status: number | undefined): boolean {
  return status !== undefined && status < 500 && status !== 429;
}

function backoffMs(attempt: number): number {
  return 400 * 2 ** (attempt - 1);
}

function retryDelayMs(response: Response, attempt: number, now: () => number): number {
  const header = response.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
    const date = Date.parse(header);
    if (!Number.isNaN(date)) {
      return Math.max(0, date - now());
    }
  }
  return backoffMs(attempt);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}
