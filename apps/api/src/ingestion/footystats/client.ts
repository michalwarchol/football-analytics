import { z } from "zod";
import type { IngestionLogger } from "../types.js";

const pageSchema = z
  .object({
    success: z.boolean(),
    pager: z
      .object({
        current_page: z.number(),
        max_page: z.number(),
        results_per_page: z.number().optional(),
        total_results: z.number().optional(),
      })
      .passthrough()
      .optional(),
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
  fetchImpl?: typeof fetch;
  logger?: IngestionLogger;
}

export class FootyStatsClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly minIntervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: IngestionLogger | undefined;
  private nextRequestAt = 0;

  constructor(options: FootyStatsClientOptions) {
    if (!options.apiKey.trim()) {
      throw new ProviderRequestError("FootyStats API key is empty", undefined, 0);
    }
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl ?? "https://api.football-data-api.com").replace(/\/$/, "");
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxRetries = options.maxRetries ?? 3;
    this.minIntervalMs = options.minIntervalMs ?? 350;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.logger = options.logger;
  }

  async fetchSeasonMatches(seasonId: string, maxPerPage = 1000): Promise<{
    matches: unknown[];
    pages: number;
    fetchedAt: string;
  }> {
    const matches: unknown[] = [];
    let page = 1;
    let pagesFetched = 0;
    const fetchedAt = new Date().toISOString();

    while (page <= 100) {
      const body = await this.leagueMatches({ seasonId, page, maxPerPage });
      pagesFetched += 1;
      matches.push(...body.data);
      const maxPage = body.pager?.max_page ?? 1;
      if (page >= maxPage || body.data.length === 0) {
        break;
      }
      page += 1;
    }

    return { matches, pages: pagesFetched, fetchedAt };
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

    const payload = await this.requestJson(url);
    const parsed = pageSchema.safeParse(payload);
    if (!parsed.success) {
      throw new ProviderRequestError(
        `FootyStats response did not match the documented league-matches envelope: ${parsed.error.issues
          .map((issue) => issue.message)
          .join("; ")}`,
        200,
        1,
      );
    }
    if (!parsed.data.success) {
      throw new ProviderRequestError(
        parsed.data.message ?? "FootyStats reported an unsuccessful league-matches response",
        200,
        1,
      );
    }
    const remaining = parsed.data.metadata?.request_remaining;
    if (remaining !== undefined && Number(remaining) <= 0) {
      this.logger?.info("FootyStats request budget is exhausted", { requestRemaining: remaining });
    }
    return parsed.data;
  }

  private async requestJson(url: URL): Promise<unknown> {
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
      await this.waitForSlot();
      try {
        const response = await this.fetchImpl(url, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (response.status === 429 || response.status >= 500) {
          const body = await safeText(response);
          lastError = new ProviderRequestError(
            `FootyStats temporary failure (${response.status}): ${body.slice(0, 300)}`,
            response.status,
            attempt,
          );
          if (attempt === this.maxRetries) {
            throw lastError;
          }
          await sleep(backoffMs(attempt));
          continue;
        }
        if (!response.ok) {
          const body = await safeText(response);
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
        if (error instanceof ProviderRequestError && error.status !== undefined && error.status < 500 && error.status !== 429) {
          throw error;
        }
        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === this.maxRetries) {
          throw lastError instanceof ProviderRequestError
            ? lastError
            : new ProviderRequestError(lastError.message, undefined, attempt);
        }
        await sleep(backoffMs(attempt));
      }
    }
    throw lastError ?? new ProviderRequestError("FootyStats request failed", undefined, this.maxRetries);
  }

  private async waitForSlot(): Promise<void> {
    const now = Date.now();
    const delay = Math.max(0, this.nextRequestAt - now);
    this.nextRequestAt = Math.max(this.nextRequestAt, now) + this.minIntervalMs;
    if (delay > 0) {
      await sleep(delay);
    }
  }
}

function backoffMs(attempt: number): number {
  return 400 * 2 ** (attempt - 1);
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
