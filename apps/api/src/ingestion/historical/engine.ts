import type { PrismaClient } from "@football-analytics/database";
import { ProviderRequestError, isAuthenticationStatus } from "../footystats/client.js";
import { normalizeFootyStatsMatches } from "../footystats/normalize.js";
import { persistNormalizedDataset } from "../persist.js";
import type { IngestionLogger } from "../types.js";
import { jsonLogger } from "../types.js";
import { finishCheckpoint, markCheckpointRunning, readCheckpoint } from "./checkpoints.js";
import {
  type HistoricalDataCategory,
  type HistoricalImportConfig,
  configFingerprint,
  requestedCategories,
} from "./config.js";
import { type SeasonDiscoveryManifest, assertManifestUsable } from "./discovery.js";

export interface ImportTarget {
  competitionName: string;
  competitionCountry: string;
  competitionExternalId: string;
  providerName: string;
  competitionType: "LEAGUE" | "CUP" | "INTERNATIONAL" | "OTHER";
  competitionCategory:
    | "DOMESTIC_LEAGUE"
    | "DOMESTIC_CUP"
    | "DOMESTIC_LEAGUE_CUP"
    | "EUROPEAN_CUP"
    | "EUROPEAN_QUALIFICATION"
    | "DOMESTIC_SUPER_CUP"
    | "OTHER";
  seasonName: string;
  seasonExternalId: string;
  categories: HistoricalDataCategory[];
  checkpointStatus: "NOT_IMPORTED" | "PENDING" | "RUNNING" | "PARTIAL" | "COMPLETED" | "FAILED";
  requests: number;
  skip: boolean;
}

export interface ImportPlan {
  provider: "footystats";
  dryRun: boolean;
  configFingerprint: string;
  categories: HistoricalDataCategory[];
  seasons: ImportTarget[];
  estimatedLeagueMatchRequests: number;
  estimateBasis: string;
  blocked: string | null;
}

export interface SeasonPageSource {
  fetchSeasonMatches(
    seasonId: string,
    maxPerPage?: number,
  ): Promise<{
    matches: unknown[];
    pages: number;
    fetchedAt: string;
    pagesExpected: number | null;
    providerTotalResults: number | null;
  }>;
}

export interface SeasonImportCounts {
  providerRequests: number | null;
  fixturesInserted: number | null;
  fixturesUpdated: number | null;
  finishedMatchesInPayload: number | null;
}

export interface SeasonImportResult extends SeasonImportCounts {
  competitionName: string;
  seasonName: string;
  seasonExternalId: string;
  status: "SKIPPED" | "COMPLETED" | "PARTIAL" | "FAILED";
  message: string;
}

export interface BackfillReport {
  plan: ImportPlan;
  executed: boolean;
  stoppedReason: string | null;
  results: SeasonImportResult[];
}

const ESTIMATE_BASIS =
  "Each remaining season is estimated as one /league-matches request because max_per_page is at most 1000 and these league seasons are smaller than that. The provider does not publish the page count until the response arrives. If pager.max_page is greater than 1, the import fetches the remaining pages and the estimate was low. Retries are not included. Discovery uses a separate /league-list request and is not counted here.";

/** A completed historical checkpoint is skipped. An ongoing season is fetched again only when refreshCompleted is set. */
export function shouldSkipCompletedCheckpoint(
  checkpointStatus: string | null,
  refreshCompleted: boolean | undefined,
): boolean {
  return checkpointStatus === "COMPLETED" && refreshCompleted !== true;
}

export async function buildImportPlan(
  prisma: PrismaClient,
  input: {
    config: HistoricalImportConfig;
    manifest: SeasonDiscoveryManifest;
    dataSourceId?: string | null;
    competitionNames?: string[];
    seasonNames?: string[];
    refreshCompleted?: boolean;
  },
): Promise<ImportPlan> {
  assertManifestUsable(input.manifest);
  const fingerprint = configFingerprint(input.config);
  const categories = requestedCategories(input.config).filter((category) => category !== "PLAYER_STATISTICS");
  const wantedCompetitions = new Set(input.competitionNames ?? []);
  const wantedSeasons = new Set(input.seasonNames ?? []);
  const seasons: ImportTarget[] = [];
  for (const competition of input.manifest.competitions) {
    if (competition.availability !== "MATCHED" || !competition.competitionExternalId || !competition.country) {
      continue;
    }
    if (wantedCompetitions.size > 0 && !wantedCompetitions.has(competition.name)) {
      continue;
    }
    for (const season of competition.seasons) {
      if (season.availability !== "AVAILABLE" || !season.providerSeasonId) {
        continue;
      }
      if (wantedSeasons.size > 0 && !wantedSeasons.has(season.name)) {
        continue;
      }
      const checkpointStatus = await seasonCheckpointStatus(prisma, {
        dataSourceId: input.dataSourceId ?? null,
        competitionExternalId: competition.competitionExternalId,
        seasonExternalId: season.providerSeasonId,
        categories,
        configFingerprint: fingerprint,
      });
      const skip = shouldSkipCompletedCheckpoint(checkpointStatus, input.refreshCompleted);
      seasons.push({
        competitionName: competition.name,
        competitionCountry: competition.country,
        competitionExternalId: competition.competitionExternalId,
        providerName: competition.providerName ?? competition.name,
        competitionType: competition.providerType ?? "LEAGUE",
        competitionCategory: competition.category ?? "DOMESTIC_LEAGUE",
        seasonName: season.name,
        seasonExternalId: season.providerSeasonId,
        categories,
        checkpointStatus,
        requests: skip ? 0 : 1,
        skip,
      });
    }
  }
  seasons.sort((left, right) =>
    `${left.competitionName}:${left.seasonName}`.localeCompare(`${right.competitionName}:${right.seasonName}`),
  );
  if (wantedCompetitions.size > 0) {
    const found = new Set(seasons.map((season) => season.competitionName));
    const missing = [...wantedCompetitions].filter((name) => !found.has(name));
    if (missing.length > 0) {
      throw new Error(`No available seasons matched competition filter: ${missing.join(", ")}`);
    }
  }
  return {
    provider: "footystats",
    dryRun: true,
    configFingerprint: fingerprint,
    categories,
    seasons,
    estimatedLeagueMatchRequests: seasons.reduce((sum, season) => sum + season.requests, 0),
    estimateBasis: ESTIMATE_BASIS,
    blocked: input.config.includePlayerStatistics
      ? "includePlayerStatistics does not call /league-players from the match backfill. Use pnpm data:players:plan and pnpm data:players:sync --execute."
      : null,
  };
}

export async function runHistoricalBackfill(
  prisma: PrismaClient,
  input: {
    config: HistoricalImportConfig;
    manifest: SeasonDiscoveryManifest;
    execute: boolean;
    source: SeasonPageSource;
    competitionNames?: string[];
    seasonNames?: string[];
    refreshCompleted?: boolean;
    signal?: AbortSignal;
    beforeSeason?: (target: ImportTarget) => Promise<void> | void;
    logger?: IngestionLogger;
  },
): Promise<BackfillReport> {
  const logger = input.logger ?? jsonLogger;
  const existingSource = await prisma.dataSource.findUnique({ where: { identifier: "footystats" } });
  if (!input.execute) {
    const plan = await buildImportPlan(prisma, {
      config: input.config,
      manifest: input.manifest,
      dataSourceId: existingSource?.id ?? null,
      competitionNames: input.competitionNames,
      seasonNames: input.seasonNames,
      refreshCompleted: input.refreshCompleted,
    });
    logger.info("FootyStats historical backfill dry run", {
      seasons: plan.seasons.length,
      estimatedLeagueMatchRequests: plan.estimatedLeagueMatchRequests,
    });
    return { plan, executed: false, stoppedReason: null, results: [] };
  }
  const source =
    existingSource ??
    (await prisma.dataSource.create({
      data: { identifier: "footystats", name: "FootyStats", description: "FootyStats football data API" },
    }));
  const plan = await buildImportPlan(prisma, {
    config: input.config,
    manifest: input.manifest,
    dataSourceId: source.id,
    competitionNames: input.competitionNames,
    seasonNames: input.seasonNames,
    refreshCompleted: input.refreshCompleted,
  });
  plan.dryRun = false;
  if (plan.blocked) {
    throw new Error(plan.blocked);
  }
  const results: BackfillReport["results"] = [];
  let stoppedReason: string | null = null;
  for (const target of plan.seasons) {
    if (input.signal?.aborted) {
      stoppedReason = "Import interrupted before the next season.";
      break;
    }
    await input.beforeSeason?.(target);
    if (input.signal?.aborted) {
      stoppedReason = "Import interrupted before the next season.";
      break;
    }
    if (target.skip) {
      results.push(
        seasonResult(baseFromTarget(target), "SKIPPED", "Checkpoint is already complete for this configuration.", {
          providerRequests: 0,
          fixturesInserted: null,
          fixturesUpdated: null,
          finishedMatchesInPayload: null,
        }),
      );
      continue;
    }
    const outcome = await importSeason(prisma, source.id, input.config, target, input.source, logger, input.signal);
    results.push(outcome.result);
    if (outcome.stop) {
      stoppedReason = outcome.stop;
      break;
    }
  }
  return { plan, executed: true, stoppedReason, results };
}

async function importSeason(
  prisma: PrismaClient,
  dataSourceId: string,
  config: HistoricalImportConfig,
  target: ImportTarget,
  source: SeasonPageSource,
  logger: IngestionLogger,
  signal: AbortSignal | undefined,
): Promise<{ result: BackfillReport["results"][number]; stop: string | null }> {
  const fingerprint = configFingerprint(config);
  const checkpoints = [];
  for (const category of target.categories) {
    checkpoints.push(
      await markCheckpointRunning(prisma, {
        dataSourceId,
        competitionExternalId: target.competitionExternalId,
        competitionName: target.competitionName,
        competitionCountry: target.competitionCountry,
        seasonExternalId: target.seasonExternalId,
        seasonName: target.seasonName,
        category,
        configFingerprint: fingerprint,
      }),
    );
  }
  const base = {
    competitionName: target.competitionName,
    seasonName: target.seasonName,
    seasonExternalId: target.seasonExternalId,
  };
  try {
    if (signal?.aborted) {
      await finishAll(prisma, checkpoints, {
        status: "PARTIAL",
        pagesExpected: null,
        pagesCompleted: 0,
        recordsPersisted: 0,
        providerTotalResults: null,
        lastError: "Import interrupted before the request.",
        summary: { categories: target.categories },
      });
      return {
        result: seasonResult(base, "PARTIAL", "Import interrupted before the request.", {
          providerRequests: 0,
          fixturesInserted: null,
          fixturesUpdated: null,
          finishedMatchesInPayload: null,
        }),
        stop: "Import interrupted.",
      };
    }
    logger.info("Fetching FootyStats season", {
      competition: target.competitionName,
      season: target.seasonName,
      seasonExternalId: target.seasonExternalId,
    });
    const fetched = await source.fetchSeasonMatches(target.seasonExternalId, config.batchSize);
    if (signal?.aborted) {
      await finishAll(prisma, checkpoints, {
        status: "PARTIAL",
        pagesExpected: fetched.pagesExpected,
        pagesCompleted: 0,
        recordsPersisted: await countSeasonMatches(prisma, dataSourceId, target.seasonExternalId),
        providerTotalResults: fetched.providerTotalResults,
        lastError: "Import interrupted before persistence.",
        summary: { categories: target.categories, fetchedPages: fetched.pages },
      });
      return {
        result: seasonResult(base, "PARTIAL", "Import interrupted before persistence.", {
          providerRequests: fetched.pages,
          fixturesInserted: null,
          fixturesUpdated: null,
          finishedMatchesInPayload: null,
        }),
        stop: "Import interrupted.",
      };
    }
    const dataset = normalizeFootyStatsMatches(fetched.matches, {
      competition: {
        externalId: target.competitionExternalId,
        name: target.competitionName,
        country: target.competitionCountry,
        type: target.competitionType,
        category: target.competitionCategory,
      },
      seasonExternalId: target.seasonExternalId,
      seasonName: target.seasonName,
      fetchedAt: fetched.fetchedAt,
      include: {
        matchStatistics: config.includeMatchStatistics,
        teamStatistics: config.includeTeamStatistics,
        odds: config.includeOdds,
      },
    });
    const persisted = await persistNormalizedDataset(prisma, dataset);
    const recordsPersisted = await countSeasonMatches(prisma, dataSourceId, target.seasonExternalId);
    const fixturesInserted = persisted.insertedRecords;
    const fixturesUpdated = persisted.updatedRecords;
    const decision = decideCompletion({
      pagesFetched: fetched.pages,
      pagesExpected: fetched.pagesExpected,
      providerTotalResults: fetched.providerTotalResults,
      normalizedMatches: dataset.matches.length,
      rejectedRecords: dataset.rejectedRecords,
      ingestionStatus: persisted.status,
      failedRecords: persisted.failedRecords,
      recordsPersisted,
    });
    await finishAll(prisma, checkpoints, {
      status: decision.status,
      pagesExpected: fetched.pagesExpected,
      pagesCompleted: decision.status === "COMPLETED" ? fetched.pages : 0,
      recordsPersisted,
      providerTotalResults: fetched.providerTotalResults,
      lastError: decision.message,
      summary: {
        categories: target.categories,
        ingestionRunId: persisted.runId,
        normalizedMatches: dataset.matches.length,
        rejectedRecords: dataset.rejectedRecords,
        pagesFetched: fetched.pages,
        pagesExpected: fetched.pagesExpected,
        providerTotalResults: fetched.providerTotalResults,
        recordsPersisted,
        fixturesInserted,
        fixturesUpdated,
        dataChanged: fixturesInserted + fixturesUpdated > 0,
        providerRequests: fetched.pages,
        ...(decision.status === "COMPLETED"
          ? { validatedFetchAt: fetched.fetchedAt }
          : { attemptedFetchAt: fetched.fetchedAt }),
      },
    });
    return {
      result: seasonResult(base, decision.status, decision.message ?? "Season persisted.", {
        providerRequests: fetched.pages,
        fixturesInserted,
        fixturesUpdated,
        finishedMatchesInPayload: dataset.matches.filter((match) => match.status === "FINISHED").length,
      }),
      stop: null,
    };
  } catch (error) {
    const accessLimited = error instanceof ProviderRequestError && (isAuthenticationStatus(error.status) || error.status === 402);
    const message = accessLimited
      ? "SUBSCRIPTION_OR_ACCESS: the provider refused this season. This is an access limitation, not a score-normalization failure."
      : error instanceof Error
        ? error.message
        : "Season import failed";
    const recordsPersisted = await countSeasonMatches(prisma, dataSourceId, target.seasonExternalId);
    const status = recordsPersisted > 0 ? "PARTIAL" : "FAILED";
    await finishAll(prisma, checkpoints, {
      status,
      pagesExpected: null,
      pagesCompleted: 0,
      recordsPersisted,
      providerTotalResults: null,
      lastError: message,
      summary: {
        categories: target.categories,
        ...(accessLimited ? { limitation: "SUBSCRIPTION_OR_ACCESS" } : {}),
        ...(error instanceof ProviderRequestError && error.status === 429 ? { limitation: "HTTP_429" } : {}),
      },
    });
    if (error instanceof ProviderRequestError && error.status === 429) {
      logger.error("FootyStats returned HTTP 429. The season import stopped and can be resumed.", {
        competition: target.competitionName,
        season: target.seasonName,
        status: 429,
      });
    }
    const stop =
      error instanceof ProviderRequestError &&
      (isAuthenticationStatus(error.status) || error.status === 429 || error.status === 402)
        ? message
        : null;
    return {
      result: seasonResult(base, status, message, {
        providerRequests: null,
        fixturesInserted: null,
        fixturesUpdated: null,
        finishedMatchesInPayload: null,
      }),
      stop,
    };
  }
}

function decideCompletion(input: {
  pagesFetched: number;
  pagesExpected: number | null;
  providerTotalResults: number | null;
  normalizedMatches: number;
  rejectedRecords: number;
  ingestionStatus: "SUCCEEDED" | "FAILED" | "PARTIAL";
  failedRecords: number;
  recordsPersisted: number;
}): { status: "COMPLETED" | "PARTIAL" | "FAILED"; message: string | null } {
  const problems: string[] = [];
  if (input.normalizedMatches === 0) {
    problems.push("The provider returned no matches.");
  }
  if (input.pagesExpected !== null && input.pagesFetched < input.pagesExpected) {
    problems.push(`Fetched ${input.pagesFetched} of ${input.pagesExpected} pages.`);
  }
  if (input.pagesFetched < 1) {
    problems.push("No pages were fetched.");
  }
  if (input.providerTotalResults !== null && input.normalizedMatches !== input.providerTotalResults) {
    problems.push(
      `Normalized ${input.normalizedMatches} matches and the provider reported ${input.providerTotalResults}.`,
    );
  }
  if (input.rejectedRecords > 0) {
    problems.push(`${input.rejectedRecords} provider records were rejected.`);
  }
  if (input.ingestionStatus !== "SUCCEEDED" || input.failedRecords > 0) {
    problems.push(`Persistence status is ${input.ingestionStatus} with ${input.failedRecords} failed records.`);
  }
  if (input.recordsPersisted !== input.normalizedMatches) {
    problems.push(`Persisted ${input.recordsPersisted} matches from ${input.normalizedMatches} normalized matches.`);
  }
  if (problems.length === 0) {
    return { status: "COMPLETED", message: null };
  }
  const status = input.recordsPersisted > 0 || input.normalizedMatches > 0 ? "PARTIAL" : "FAILED";
  return { status, message: problems.join(" ") };
}

function baseFromTarget(target: ImportTarget): Pick<SeasonImportResult, "competitionName" | "seasonName" | "seasonExternalId"> {
  return {
    competitionName: target.competitionName,
    seasonName: target.seasonName,
    seasonExternalId: target.seasonExternalId,
  };
}

function seasonResult(
  base: Pick<SeasonImportResult, "competitionName" | "seasonName" | "seasonExternalId">,
  status: SeasonImportResult["status"],
  message: string,
  counts: SeasonImportCounts,
): SeasonImportResult {
  return { ...base, status, message, ...counts };
}

async function finishAll(
  prisma: PrismaClient,
  checkpoints: Array<{ id: string }>,
  input: {
    status: "PARTIAL" | "COMPLETED" | "FAILED";
    pagesExpected: number | null;
    pagesCompleted: number;
    recordsPersisted: number;
    providerTotalResults: number | null;
    lastError: string | null;
    summary: Record<string, unknown>;
  },
): Promise<void> {
  for (const checkpoint of checkpoints) {
    await finishCheckpoint(prisma, checkpoint.id, input);
  }
}

async function countSeasonMatches(prisma: PrismaClient, dataSourceId: string, seasonExternalId: string): Promise<number> {
  const mapping = await prisma.providerEntityMapping.findFirst({
    where: { dataSourceId, entityType: "SEASON", externalId: seasonExternalId },
    select: { seasonId: true },
  });
  if (!mapping?.seasonId) {
    return 0;
  }
  return prisma.match.count({ where: { seasonId: mapping.seasonId } });
}

async function seasonCheckpointStatus(
  prisma: PrismaClient,
  input: {
    dataSourceId: string | null;
    competitionExternalId: string;
    seasonExternalId: string;
    categories: HistoricalDataCategory[];
    configFingerprint: string;
  },
): Promise<ImportTarget["checkpointStatus"]> {
  if (!input.dataSourceId || input.categories.length === 0) {
    return "NOT_IMPORTED";
  }
  const rows = await Promise.all(
    input.categories.map((category) =>
      readCheckpoint(prisma, {
        dataSourceId: input.dataSourceId!,
        competitionExternalId: input.competitionExternalId,
        competitionName: "",
        competitionCountry: "",
        seasonExternalId: input.seasonExternalId,
        seasonName: "",
        category,
        configFingerprint: input.configFingerprint,
      }),
    ),
  );
  if (rows.every((row) => row === null)) {
    return "NOT_IMPORTED";
  }
  if (rows.every((row) => row?.status === "COMPLETED")) {
    return "COMPLETED";
  }
  if (rows.some((row) => row?.status === "FAILED")) {
    return "FAILED";
  }
  if (rows.some((row) => row?.status === "PARTIAL")) {
    return "PARTIAL";
  }
  if (rows.some((row) => row?.status === "RUNNING")) {
    return "RUNNING";
  }
  return "PENDING";
}
