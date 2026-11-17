import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@football-analytics/database";
import { COMPETITIONS, competitionKeyFor, CURRENT_SEASON, HISTORICAL_SEASONS } from "./constants.js";
import type { StrategyFixture } from "./fixtures.js";
import type { PilotPlayer } from "./validation-pilot.js";

const SEASONS = [...HISTORICAL_SEASONS, CURRENT_SEASON];

export interface LoadedInputs {
  fixtures: StrategyFixture[];
  research: { earlier: PilotPlayer[]; later: PilotPlayer[]; earlierCutoff: string; laterCutoff: string } | null;
  observedPagesByCompetition: Map<string, number>;
  localEvidence: {
    currentPlayerSeasonRows: number | null;
    premierLeague2022PlayerMatchRows: number | null;
    premierLeague2022DatedMemberships: number | null;
  };
  tableCounts: Record<string, number>;
}

export async function loadStrategyInputs(prisma: PrismaClient, researchDirectory: string): Promise<LoadedInputs> {
  const [matches, checkpoints, currentRows, playerMatchRows, datedMemberships] = await Promise.all([
    prisma.match.findMany({
      where: {
        season: {
          name: { in: SEASONS },
          competition: { OR: COMPETITIONS.map((competition) => ({ name: competition.name, country: competition.country })) },
        },
      },
      select: {
        id: true,
        kickoffTime: true,
        kickoffPrecision: true,
        status: true,
        season: { select: { name: true, competition: { select: { name: true, country: true } } } },
      },
      orderBy: [{ kickoffTime: "asc" }, { id: "asc" }],
    }),
    prisma.historicalImportCheckpoint.findMany({
      where: {
        category: "PLAYER_STATISTICS",
        seasonName: CURRENT_SEASON,
        competitionName: { in: COMPETITIONS.map((competition) => competition.name) },
      },
      select: {
        competitionName: true,
        competitionCountry: true,
        status: true,
        pagesCompleted: true,
        pagesExpected: true,
      },
    }),
    prisma.playerSeasonStatistics.count({
      where: {
        provenance: "CURRENT_OBSERVATION",
        season: {
          name: CURRENT_SEASON,
          competition: { OR: COMPETITIONS.map((competition) => ({ name: competition.name, country: competition.country })) },
        },
      },
    }),
    prisma.playerMatchStatistics.count({
      where: { match: { season: { name: "2022/2023", competition: { name: "Premier League", country: "England" } } } },
    }),
    prisma.playerTeamMembership.count({
      where: {
        validFrom: { not: null },
        season: { name: "2022/2023", competition: { name: "Premier League", country: "England" } },
      },
    }),
  ]);
  const fixtures: StrategyFixture[] = [];
  for (const match of matches) {
    const key = competitionKeyFor(match.season.competition.name, match.season.competition.country);
    if (!key) {
      continue;
    }
    fixtures.push({
      competitionKey: key,
      competitionName: match.season.competition.name,
      country: match.season.competition.country,
      seasonName: match.season.name,
      matchId: match.id,
      kickoffTime: match.kickoffTime.toISOString(),
      kickoffPrecision: match.kickoffPrecision,
      status: match.status,
    });
  }
  const observedPagesByCompetition = new Map<string, number>();
  for (const checkpoint of checkpoints) {
    if (checkpoint.status !== "COMPLETED" || checkpoint.pagesExpected === null || checkpoint.pagesCompleted !== checkpoint.pagesExpected) {
      continue;
    }
    const key = competitionKeyFor(checkpoint.competitionName, checkpoint.competitionCountry);
    if (!key) {
      continue;
    }
    const current = observedPagesByCompetition.get(key) ?? 0;
    if (checkpoint.pagesExpected > current) {
      observedPagesByCompetition.set(key, checkpoint.pagesExpected);
    }
  }
  return {
    fixtures,
    research: await readResearchPlayers(researchDirectory),
    observedPagesByCompetition,
    localEvidence: {
      currentPlayerSeasonRows: currentRows,
      premierLeague2022PlayerMatchRows: playerMatchRows,
      premierLeague2022DatedMemberships: datedMemberships,
    },
    tableCounts: await countGuardedTables(prisma),
  };
}

export async function countGuardedTables(prisma: PrismaClient): Promise<Record<string, number>> {
  const [matches, predictions, players, snapshots, deployed, raw] = await Promise.all([
    prisma.match.count(),
    prisma.prospectivePrediction.count(),
    prisma.playerSeasonStatistics.count(),
    prisma.playerStatisticsSnapshot.count(),
    prisma.deployedModel.count(),
    prisma.rawProviderRecord.count(),
  ]);
  return {
    Match: matches,
    ProspectivePrediction: predictions,
    PlayerSeasonStatistics: players,
    PlayerStatisticsSnapshot: snapshots,
    DeployedModel: deployed,
    RawProviderRecord: raw,
  };
}

export function sameCounts(before: Record<string, number>, after: Record<string, number>): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (before[key] !== after[key]) {
      return false;
    }
  }
  return true;
}

export async function readResearchPlayers(researchDirectory: string): Promise<LoadedInputs["research"]> {
  const directory = path.join(researchDirectory, "premier-league", "2022-2023", "snapshots");
  let names: string[];
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return null;
  }
  if (names.length < 2) {
    return null;
  }
  const snapshots = [];
  for (const name of names) {
    const parsed = JSON.parse(await readFile(path.join(directory, name), "utf8")) as unknown;
    const players = parseSnapshot(parsed);
    if (!players) {
      return null;
    }
    snapshots.push(players);
  }
  snapshots.sort((left, right) => left.cutoff.localeCompare(right.cutoff));
  const earlier = snapshots[0];
  const later = snapshots.at(-1);
  if (!earlier || !later || earlier.cutoff === later.cutoff) {
    return null;
  }
  return { earlier: earlier.players, later: later.players, earlierCutoff: earlier.cutoff, laterCutoff: later.cutoff };
}

function parseSnapshot(parsed: unknown): { cutoff: string; players: PilotPlayer[] } | null {
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { records?: unknown }).records)) {
    return null;
  }
  const snapshot = parsed as { requestedCutoff?: unknown; records: unknown[] };
  if (typeof snapshot.requestedCutoff !== "string") {
    return null;
  }
  const players: PilotPlayer[] = [];
  for (const record of snapshot.records) {
    const player = parsePlayer(record, snapshot.requestedCutoff);
    if (!player) {
      return null;
    }
    players.push(player);
  }
  return { cutoff: snapshot.requestedCutoff, players };
}

function parsePlayer(record: unknown, requestedCutoff: string): PilotPlayer | null {
  if (!record || typeof record !== "object") {
    return null;
  }
  const row = record as {
    providerPlayerId?: unknown;
    playerName?: unknown;
    statistics?: unknown;
    membership?: unknown;
  };
  if (typeof row.providerPlayerId !== "string" || typeof row.playerName !== "string" || !row.statistics || typeof row.statistics !== "object" || !row.membership || typeof row.membership !== "object") {
    return null;
  }
  const statistics = row.statistics as Record<string, unknown>;
  const membership = row.membership as { rawClubTeamId?: unknown; classification?: unknown; suspectedClubChange?: unknown };
  if (typeof membership.classification !== "string" || typeof membership.suspectedClubChange !== "boolean") {
    return null;
  }
  return {
    providerPlayerId: row.providerPlayerId,
    playerName: row.playerName,
    requestedCutoff,
    appearances: numberOrNull(statistics.appearances),
    minutesPlayed: numberOrNull(statistics.minutesPlayed),
    goals: numberOrNull(statistics.goals),
    assists: numberOrNull(statistics.assists),
    yellowCards: numberOrNull(statistics.yellowCards),
    redCards: numberOrNull(statistics.redCards),
    cleanSheets: numberOrNull(statistics.cleanSheets),
    goalsConceded: numberOrNull(statistics.goalsConceded),
    lastMatchAt: typeof statistics.lastMatchAt === "string" ? statistics.lastMatchAt : null,
    rawClubTeamId: typeof membership.rawClubTeamId === "string" ? membership.rawClubTeamId : null,
    membershipClassification: membership.classification,
    suspectedClubChange: membership.suspectedClubChange,
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
