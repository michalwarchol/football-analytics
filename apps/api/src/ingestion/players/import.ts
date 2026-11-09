import type { PrismaClient } from "@football-analytics/database";
import { finishCheckpoint, markCheckpointRunning, readCheckpoint } from "../historical/checkpoints.js";
import { playerConfigFingerprint, type PlayerIngestionConfig } from "./config.js";
import type { PlannedPlayerSeason } from "./plan.js";
import { loadIdentityIndex, persistLeaguePlayerPage, type PagePersistResult } from "./store.js";

export interface LeaguePlayerPage {
  data: unknown[];
  pager?: { max_page?: number; total_results?: number };
  fetchedAt: string;
}

export interface PlayerPageSource {
  fetchLeaguePlayers(input: { seasonId: string; page: number; includeStats: boolean; maxTime?: number }): Promise<LeaguePlayerPage>;
}

export interface PlayerImportSeasonResult {
  competitionName: string;
  seasonName: string;
  providerSeasonId: string | null;
  status: "SKIPPED" | "COMPLETED" | "PARTIAL" | "FAILED" | "BLOCKED";
  requests: number;
  pagesCompleted: number;
  pagesExpected: number | null;
  playersSeen: number;
  reason: string | null;
}

export async function runPlayerImport(
  prisma: PrismaClient,
  input: {
    config: PlayerIngestionConfig;
    planRows: PlannedPlayerSeason[];
    execute: boolean;
    source: PlayerPageSource;
    now?: Date;
  },
): Promise<{ executed: boolean; providerRequests: number; results: PlayerImportSeasonResult[]; totals: PagePersistResult | null }> {
  if (!input.execute) {
    return {
      executed: false,
      providerRequests: 0,
      results: input.planRows.map((row) => ({
        competitionName: row.competitionName,
        seasonName: row.seasonName,
        providerSeasonId: row.providerSeasonId,
        status: "SKIPPED",
        requests: 0,
        pagesCompleted: 0,
        pagesExpected: null,
        playersSeen: 0,
        reason: "Dry run. Pass --execute and set enabled to true before any provider request.",
      })),
      totals: null,
    };
  }
  if (!input.config.enabled) {
    return {
      executed: false,
      providerRequests: 0,
      results: input.planRows.map((row) => ({
        competitionName: row.competitionName,
        seasonName: row.seasonName,
        providerSeasonId: row.providerSeasonId,
        status: "BLOCKED",
        requests: 0,
        pagesCompleted: 0,
        pagesExpected: null,
        playersSeen: 0,
        reason: "player ingestion enabled is false. No provider request was sent.",
      })),
      totals: null,
    };
  }
  const dataSource = await ensureFootyStatsSource(prisma);
  const fingerprint = playerConfigFingerprint(input.config);
  const totals = emptyTotals();
  const results: PlayerImportSeasonResult[] = [];
  let requests = 0;
  for (const row of input.planRows) {
    if (!input.config.refreshCompleted && row.competitionExternalId && row.providerSeasonId) {
      const completed = await findReusableCompletedPlayerCheckpoint(prisma, {
        dataSourceId: dataSource.id,
        competitionExternalId: row.competitionExternalId,
        seasonExternalId: row.providerSeasonId,
      });
      if (completed) {
        results.push({
          competitionName: row.competitionName,
          seasonName: row.seasonName,
          providerSeasonId: row.providerSeasonId,
          status: "SKIPPED",
          requests: 0,
          pagesCompleted: completed.pagesCompleted,
          pagesExpected: completed.pagesExpected,
          playersSeen: 0,
          reason: "A completed player checkpoint already covers this league-season. refreshCompleted is false, so those pages were not requested again.",
        });
        continue;
      }
    }
    if (requests >= input.config.maxRequests) {
      results.push(blocked(row, "maxRequests was reached. This season was not requested."));
      continue;
    }
    if (!row.providerSeasonId || row.limitation) {
      results.push(blocked(row, row.limitation ?? "Provider season id is missing."));
      continue;
    }
    if (!row.internalSeasonId || !row.competitionExternalId) {
      results.push(blocked(row, "The internal season or competition mapping is missing. The season was not requested."));
      continue;
    }
    const checkpointKey = {
      dataSourceId: dataSource.id,
      competitionExternalId: row.competitionExternalId,
      competitionName: row.competitionName,
      competitionCountry: row.country,
      seasonExternalId: row.providerSeasonId,
      seasonName: row.seasonName,
      category: "PLAYER_STATISTICS" as const,
      configFingerprint: fingerprint,
    };
    const existing = await readCheckpoint(prisma, checkpointKey);
    if (existing?.status === "COMPLETED" && !input.config.refreshCompleted) {
      results.push({
        competitionName: row.competitionName,
        seasonName: row.seasonName,
        providerSeasonId: row.providerSeasonId,
        status: "SKIPPED",
        requests: 0,
        pagesCompleted: existing.pagesCompleted,
        pagesExpected: existing.pagesExpected,
        playersSeen: 0,
        reason: "Checkpoint is already COMPLETED. Pass refreshCompleted only when a new authorized fetch is intended.",
      });
      continue;
    }
    const running = await markCheckpointRunning(prisma, checkpointKey);
    const importRun = await prisma.dataIngestionRun.create({
      data: { dataSourceId: dataSource.id, status: "RUNNING", summary: { competition: row.competitionName, season: row.seasonName } },
    });
    const index = await loadIdentityIndex(prisma, dataSource.id);
    let page = existing && existing.status === "PARTIAL" ? existing.pagesCompleted + 1 : 1;
    if (page < 1) {
      page = 1;
    }
    let pagesExpected: number | null = null;
    let providerTotal: number | null = null;
    let seasonRequests = 0;
    let playersSeen = 0;
    let pagesCompleted = existing?.status === "PARTIAL" ? existing.pagesCompleted : 0;
    let failure: string | null = null;
    while (page <= input.config.maxPages && requests < input.config.maxRequests) {
      let body: LeaguePlayerPage;
      try {
        body = await input.source.fetchLeaguePlayers({
          seasonId: row.providerSeasonId,
          page,
          includeStats: input.config.includeStats,
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : "Player page request failed";
        break;
      }
      requests += 1;
      seasonRequests += 1;
      const persisted = await persistLeaguePlayerPage(
        prisma,
        {
          dataSourceId: dataSource.id,
          seasonId: row.internalSeasonId,
          seasonExternalId: row.providerSeasonId,
          importRunId: importRun.id,
          fetchedAt: new Date(body.fetchedAt),
          observedAt: input.now ?? new Date(),
          currentSeason: row.currentSeason,
          maxTime: null,
          publishedAt: null,
          endpoint: "/league-players",
          requestParameters: {
            season_id: row.providerSeasonId,
            page,
            include: input.config.includeStats ? "stats" : null,
            max_time: null,
          },
        },
        body.data,
        index,
      );
      addTotals(totals, persisted);
      playersSeen += persisted.playersSeen;
      pagesCompleted = page;
      pagesExpected = body.pager?.max_page ?? pagesExpected;
      providerTotal = body.pager?.total_results ?? providerTotal;
      const maxPage = body.pager?.max_page ?? page;
      if (page >= maxPage || body.data.length === 0) {
        page = maxPage;
        break;
      }
      page += 1;
    }
    const complete = !failure && pagesExpected !== null && pagesCompleted >= pagesExpected;
    const status = failure ? (pagesCompleted > 0 ? "PARTIAL" : "FAILED") : complete ? "COMPLETED" : "PARTIAL";
    const reason = failure ?? (complete ? null : "The page cap was reached before pager.max_page. The season is not fully synchronized.");
    await finishCheckpoint(prisma, running.id, {
      status: status === "FAILED" ? "FAILED" : status === "COMPLETED" ? "COMPLETED" : "PARTIAL",
      pagesExpected,
      pagesCompleted,
      recordsPersisted: playersSeen,
      providerTotalResults: providerTotal,
      lastError: reason,
      summary: { requests: seasonRequests, playersSeen, partialReason: reason },
    });
    await prisma.dataIngestionRun.update({
      where: { id: importRun.id },
      data: {
        status: status === "COMPLETED" ? "SUCCEEDED" : status === "FAILED" ? "FAILED" : "PARTIAL",
        completedAt: input.now ?? new Date(),
        processedRecords: playersSeen,
        insertedRecords: totals.playersCreated,
        errorMessage: reason,
      },
    });
    results.push({
      competitionName: row.competitionName,
      seasonName: row.seasonName,
      providerSeasonId: row.providerSeasonId,
      status,
      requests: seasonRequests,
      pagesCompleted,
      pagesExpected,
      playersSeen,
      reason,
    });
  }
  return { executed: true, providerRequests: requests, results, totals };
}

async function findReusableCompletedPlayerCheckpoint(
  prisma: PrismaClient,
  input: { dataSourceId: string; competitionExternalId: string; seasonExternalId: string },
): Promise<{ pagesCompleted: number; pagesExpected: number } | null> {
  const rows = await prisma.historicalImportCheckpoint.findMany({
    where: {
      dataSourceId: input.dataSourceId,
      competitionExternalId: input.competitionExternalId,
      seasonExternalId: input.seasonExternalId,
      category: "PLAYER_STATISTICS",
      status: "COMPLETED",
    },
    select: { pagesCompleted: true, pagesExpected: true },
  });
  const completed = rows.filter(
    (row): row is { pagesCompleted: number; pagesExpected: number } => row.pagesExpected !== null && row.pagesCompleted >= row.pagesExpected,
  );
  return completed.sort((left, right) => right.pagesCompleted - left.pagesCompleted)[0] ?? null;
}

async function ensureFootyStatsSource(prisma: PrismaClient): Promise<{ id: string }> {
  const existing = await prisma.dataSource.findUnique({ where: { identifier: "footystats" } });
  if (existing) {
    return existing;
  }
  return prisma.dataSource.create({
    data: { identifier: "footystats", name: "FootyStats", description: "FootyStats football data API" },
  });
}

function blocked(row: PlannedPlayerSeason, reason: string): PlayerImportSeasonResult {
  return {
    competitionName: row.competitionName,
    seasonName: row.seasonName,
    providerSeasonId: row.providerSeasonId,
    status: "BLOCKED",
    requests: 0,
    pagesCompleted: 0,
    pagesExpected: null,
    playersSeen: 0,
    reason,
  };
}

function emptyTotals(): PagePersistResult {
  return {
    playersSeen: 0,
    playersCreated: 0,
    observationsInserted: 0,
    observationsDeduplicated: 0,
    snapshotsInserted: 0,
    membershipsInserted: 0,
    unresolvedTeams: 0,
    duplicateNameCandidates: 0,
    missingNames: 0,
    issues: [],
  };
}

function addTotals(target: PagePersistResult, page: PagePersistResult): void {
  target.playersSeen += page.playersSeen;
  target.playersCreated += page.playersCreated;
  target.observationsInserted += page.observationsInserted;
  target.observationsDeduplicated += page.observationsDeduplicated;
  target.snapshotsInserted += page.snapshotsInserted;
  target.membershipsInserted += page.membershipsInserted;
  target.unresolvedTeams += page.unresolvedTeams;
  target.duplicateNameCandidates += page.duplicateNameCandidates;
  target.missingNames += page.missingNames;
  target.issues.push(...page.issues);
}
