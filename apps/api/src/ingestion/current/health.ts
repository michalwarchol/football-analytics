import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@football-analytics/database";
import type { CurrentSeasonConfig } from "./config.js";
import { classifyFixtureChanges } from "./refresh.js";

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
    if (league.latestFetchedAt === null) continue;
    const age = now.getTime() - Date.parse(league.latestFetchedAt);
    if (age > staleHours * 60 * 60 * 1000) {
      warnings.push(`${league.competition} latest fetch is older than ${staleHours} hours.`);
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

export async function writeCurrentSeasonHealth(report: CurrentSeasonHealthReport, filePath: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`);
}
