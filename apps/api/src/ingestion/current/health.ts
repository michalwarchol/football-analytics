import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@football-analytics/database";
import type { CurrentSeasonConfig } from "./config.js";
import { classifyFixtureChanges } from "./refresh.js";
import { describeCompetitionSync, syncAgeHours, type SyncCheckpointView } from "./sync-state.js";

export interface CurrentSeasonHealthReport {
  kind: "current_season_ingestion_health";
  generatedAt: string;
  season: string;
  providerCalled: false;
  refreshCompleted: boolean;
  leagues: Array<{
    competition: string;
    fixtures: number;
    byStatus: Record<string, number>;
    rescheduledFixtures: number;
    postponedFixtures: number;
    cancelledFixtures: number;
    latestFetchedAt: string | null;
    synchronization: {
      competitionId: string | null;
      competitionExternalId: string | null;
      providerSeasonId: string | null;
      attemptAt: string | null;
      lastSuccessfulValidatedFetchAt: string | null;
      lastSuccessfulCompleteSyncAt: string | null;
      lastChangedDataAt: string | null;
      requestCount: number | null;
      completionState: string;
      latestAttemptStatus: string | null;
      error: string | null;
    };
  }>;
  checkpoints: {
    ongoingCompleted: number;
    ongoingOther: number;
    historicalCompleted: number;
    note: string;
  };
  requestVolume: {
    estimatedLeagueMatchRequestsPerSync: number;
    minIntervalMs: number;
    maxConcurrency: number;
    note: string;
  };
  warnings: string[];
}

export async function buildCurrentSeasonHealth(
  prisma: PrismaClient,
  config: CurrentSeasonConfig,
  now = new Date(),
): Promise<CurrentSeasonHealthReport> {
  const leagueNames = config.leagues.map((league) => league.name);
  const matches = await prisma.match.findMany({
    where: { season: { name: config.season, competition: { name: { in: leagueNames } } } },
    select: {
      id: true,
      status: true,
      season: { select: { competition: { select: { name: true } } } },
      observations: {
        select: { status: true, eventTime: true, fetchedAt: true },
        orderBy: { firstObservedAt: "asc" },
      },
    },
  });
  const byLeague = new Map<string, typeof matches>();
  for (const match of matches) {
    const name = match.season.competition.name;
    byLeague.set(name, [...(byLeague.get(name) ?? []), match]);
  }
  const seasons = await prisma.season.findMany({
    where: { name: config.season, competition: { name: { in: leagueNames } } },
    select: { competition: { select: { id: true, name: true } } },
  });
  const competitionIds = new Map(seasons.map((season) => [season.competition.name, season.competition.id]));
  const checkpointRows = await prisma.historicalImportCheckpoint.findMany({
    where: { seasonName: config.season, competitionName: { in: leagueNames } },
    select: {
      competitionName: true,
      competitionExternalId: true,
      seasonExternalId: true,
      category: true,
      configFingerprint: true,
      status: true,
      startedAt: true,
      completedAt: true,
      pagesCompleted: true,
      lastError: true,
      summary: true,
      attempts: {
        orderBy: { startedAt: "desc" },
        take: 20,
        select: { status: true, startedAt: true, completedAt: true, pagesFetched: true, errorMessage: true },
      },
    },
  });
  const syncByCompetition = new Map<string, ReturnType<typeof describeCompetitionSync>>();
  const rowsByCompetition = new Map<string, SyncCheckpointView[]>();
  for (const row of checkpointRows) {
    const view: SyncCheckpointView = {
      competitionExternalId: row.competitionExternalId,
      seasonExternalId: row.seasonExternalId,
      category: row.category,
      configFingerprint: row.configFingerprint,
      status: row.status,
      startedAt: row.startedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      pagesCompleted: row.pagesCompleted,
      lastError: row.lastError,
      summary: asRecord(row.summary),
      attempts: row.attempts.map((attempt) => ({
        status: attempt.status,
        startedAt: attempt.startedAt.toISOString(),
        completedAt: attempt.completedAt?.toISOString() ?? null,
        pagesFetched: attempt.pagesFetched,
        errorMessage: attempt.errorMessage,
      })),
    };
    rowsByCompetition.set(row.competitionName, [...(rowsByCompetition.get(row.competitionName) ?? []), view]);
  }
  for (const [name, rows] of rowsByCompetition) {
    syncByCompetition.set(name, describeCompetitionSync(rows));
  }
  const leagues = leagueNames.map((competition) => {
    const rows = byLeague.get(competition) ?? [];
    const byStatus: Record<string, number> = {};
    let rescheduledFixtures = 0;
    let postponedFixtures = 0;
    let cancelledFixtures = 0;
    let latest: Date | null = null;
    for (const row of rows) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      const changes = classifyFixtureChanges(
        row.observations.map((observation) => ({
          status: observation.status,
          eventTime: observation.eventTime.toISOString(),
        })),
      );
      if (changes.rescheduled) rescheduledFixtures += 1;
      if (changes.postponed) postponedFixtures += 1;
      if (changes.cancelled) cancelledFixtures += 1;
      for (const observation of row.observations) {
        if (latest === null || observation.fetchedAt > latest) latest = observation.fetchedAt;
      }
    }
    return {
      competition,
      fixtures: rows.length,
      byStatus,
      rescheduledFixtures,
      postponedFixtures,
      cancelledFixtures,
      latestFetchedAt: latest ? latest.toISOString() : null,
      synchronization: {
        competitionId: competitionIds.get(competition) ?? null,
        ...syncByCompetition.get(competition) ?? {
          competitionExternalId: null,
          providerSeasonId: null,
          attemptAt: null,
          lastSuccessfulValidatedFetchAt: null,
          lastSuccessfulCompleteSyncAt: null,
          requestCount: null,
          completionState: "MISSING",
          latestAttemptStatus: null,
          error: null,
        },
        lastChangedDataAt: latest ? latest.toISOString() : null,
      },
    };
  });
  const checkpoints = await prisma.historicalImportCheckpoint.findMany({
    select: { seasonName: true, status: true },
  });
  const ongoing = checkpoints.filter((row) => row.seasonName === config.season);
  const historicalCompleted = checkpoints.filter((row) => row.seasonName !== config.season && row.status === "COMPLETED").length;
  const warnings: string[] = [];
  if (leagues.every((league) => league.fixtures === 0)) {
    warnings.push("No current-season league fixtures are stored. Discovery or sync has not populated this season.");
  }
  const staleHours = 48;
  for (const league of leagues) {
    const checkedAt = league.synchronization.lastSuccessfulCompleteSyncAt;
    if (checkedAt === null) {
      warnings.push(`${league.competition} has no successful complete synchronization.`);
      continue;
    }
    const age = syncAgeHours(now, checkedAt);
    if (age.anomaly === "clock_skew") {
      warnings.push(`${league.competition} synchronization timestamp is ${Math.abs(age.ageHours).toFixed(1)} hours ahead of the health clock.`);
    } else if (age.anomaly === null && age.ageHours > staleHours) {
      warnings.push(`${league.competition} last successful synchronization is older than ${staleHours} hours.`);
    }
  }
  return {
    kind: "current_season_ingestion_health",
    generatedAt: now.toISOString(),
    season: config.season,
    providerCalled: false,
    refreshCompleted: config.refreshCompleted,
    leagues,
    checkpoints: {
      ongoingCompleted: ongoing.filter((row) => row.status === "COMPLETED").length,
      ongoingOther: ongoing.filter((row) => row.status !== "COMPLETED").length,
      historicalCompleted,
      note: "Checkpoint identity includes the provider season id. A COMPLETED historical season is not the ongoing season and is not refreshed unless that season is targeted with refreshCompleted.",
    },
    requestVolume: {
      estimatedLeagueMatchRequestsPerSync: config.leagues.length + config.cups.length,
      minIntervalMs: config.minIntervalMs,
      maxConcurrency: config.maxConcurrency,
      note: "The estimate is one league-matches call per configured competition before pagination. Odds are not requested. Discover is a separate explicit call.",
    },
    warnings,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

export async function writeCurrentSeasonHealth(report: CurrentSeasonHealthReport, filePath: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`);
}
