import type { PrismaClient } from "@football-analytics/database";
import { readFile } from "node:fs/promises";
import { FootyStatsClient, type FootyStatsClientOptions } from "./footystats/client.js";
import { normalizeFootyStatsMatches, type FootyStatsNormalizeContext } from "./footystats/normalize.js";
import { normalizeMatchCsv, type CsvNormalizeOptions } from "./csv/normalize.js";
import { normalizeStatsBomb } from "./statsbomb/normalize.js";
import { persistNormalizedDataset } from "./persist.js";
import type { MatchFetchProvider } from "./provider.js";
import type { IngestionLogger, IngestionResult, NormalizedDataset } from "./types.js";
import { jsonLogger } from "./types.js";

export const DEMO_SEASON_ID = "1625";
export const DEMO_API_KEY = "example";

export function createFootyStatsProvider(options: FootyStatsClientOptions): MatchFetchProvider {
  const client = new FootyStatsClient(options);
  return {
    identifier: "footystats",
    displayName: "FootyStats",
    capabilities: { competitions: false, seasons: false, teams: false, matches: true },
    fetchMatches(request) {
      return client.fetchSeasonMatches(request.seasonExternalId, request.maxPerPage ?? 1000);
    },
  };
}

export async function ingestFootyStatsSeason(
  prisma: PrismaClient,
  input: {
    client?: FootyStatsClientOptions;
    context: FootyStatsNormalizeContext;
    logger?: IngestionLogger;
  },
): Promise<IngestionResult> {
  const logger = input.logger ?? jsonLogger;
  if (!input.client?.apiKey) {
    throw new Error("FootyStats API key is required");
  }
  const provider = createFootyStatsProvider({ ...input.client, logger });
  logger.info("Fetching FootyStats league matches", {
    seasonExternalId: input.context.seasonExternalId,
    competition: input.context.competition.name,
  });
  const fetched = await provider.fetchMatches({ seasonExternalId: input.context.seasonExternalId });
  const dataset = normalizeFootyStatsMatches(fetched.matches, {
    ...input.context,
    fetchedAt: fetched.fetchedAt,
  });
  logger.info("Persisting FootyStats matches", {
    matches: dataset.matches.length,
    rejected: dataset.rejectedRecords,
    pages: fetched.pages,
  });
  return persistNormalizedDataset(prisma, dataset);
}

export async function ingestCsv(
  prisma: PrismaClient,
  options: CsvNormalizeOptions,
  logger: IngestionLogger = jsonLogger,
): Promise<IngestionResult> {
  const dataset = normalizeMatchCsv(options);
  logger.info("Persisting CSV matches", { matches: dataset.matches.length, rejected: dataset.rejectedRecords });
  return persistNormalizedDataset(prisma, dataset);
}

export async function ingestStatsBomb(
  prisma: PrismaClient,
  input: { competitions?: unknown[]; matches?: unknown[]; fetchedAt?: string },
  logger: IngestionLogger = jsonLogger,
): Promise<IngestionResult[]> {
  const datasets = normalizeStatsBomb(input);
  const results: IngestionResult[] = [];
  for (const dataset of datasets) {
    logger.info("Persisting StatsBomb dataset", {
      competition: dataset.competition.name,
      season: dataset.season.name,
      matches: dataset.matches.length,
    });
    results.push(await persistNormalizedDataset(prisma, dataset));
  }
  return results;
}

export async function readJsonFile(filePath: string): Promise<unknown> {
  const text = await readFile(filePath, "utf8");
  return JSON.parse(text) as unknown;
}

export type { NormalizedDataset };
