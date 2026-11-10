import type { PrismaClient } from "@football-analytics/database";
import { CURRENT_OBSERVATION_COLLECTION_DATE } from "./format.js";
import { buildStoredCurrentSnapshot, playerFromProviderRecord } from "./parse.js";
import type {
  ExperimentPlayer,
  DatedMembership,
  FirstAppearance,
  MaxTimeExperimentReadModel,
  PlayerMatchEvidence,
  PremierLeagueSeasonRef,
  SeasonFixture,
  SeasonResolution,
  StoredCurrentObservation,
} from "./types.js";

interface CurrentStatisticRow {
  externalPlayerId: string;
  fetchedAt: string;
  firstObservedAt: string;
  publishedAt: string | null;
  rawChecksum: string;
  player: ExperimentPlayer;
}

export function emptyStoredObservation(): StoredCurrentObservation {
  return {
    snapshot: null,
    collectionDate: CURRENT_OBSERVATION_COLLECTION_DATE,
    playersOnCollectionDate: 0,
    playersFromOtherObservationDates: 0,
    otherProvenanceRowsLeftUntouched: 0,
    reclassifiedCurrentObservations: 0,
    timestampRewrites: 0,
  };
}

export function selectCurrentRows<T extends { externalPlayerId: string; fetchedAt: string; firstObservedAt: string }>(
  rows: T[],
  collectionDate: string,
): { selected: T[]; onDate: number; otherDates: number } {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const current = grouped.get(row.externalPlayerId) ?? [];
    current.push(row);
    grouped.set(row.externalPlayerId, current);
  }
  const selected: T[] = [];
  let onDate = 0;
  let otherDates = 0;
  for (const group of grouped.values()) {
    const dated = group.filter((row) => row.fetchedAt.slice(0, 10) === collectionDate || row.firstObservedAt.slice(0, 10) === collectionDate);
    const pool = dated.length > 0 ? dated : group;
    if (dated.length > 0) {
      onDate += 1;
    } else {
      otherDates += 1;
    }
    pool.sort((left, right) => right.fetchedAt.localeCompare(left.fetchedAt));
    const chosen = pool[0];
    if (chosen) {
      selected.push(chosen);
    }
  }
  return { selected, onDate, otherDates };
}

export function unavailableReader(reason: string): MaxTimeExperimentReadModel {
  return {
    async premierLeagueSeason() {
      return { status: "UNAVAILABLE", reason };
    },
    async currentObservation() {
      return emptyStoredObservation();
    },
    async fixtures() {
      return [];
    },
    async firstAppearances() {
      return [];
    },
    async matchParticipation() {
      return [];
    },
    async datedMemberships() {
      return [];
    },
  };
}

export function createPrismaMaxTimeReader(prisma: PrismaClient): MaxTimeExperimentReadModel {
  return {
    premierLeagueSeason: () => readPremierLeagueSeason(prisma, "2026/2027"),
    currentObservation: (season) => readCurrentObservation(prisma, season),
    fixtures: (internalSeasonId) => readFixtures(prisma, internalSeasonId),
    firstAppearances: (internalSeasonId) => readFirstAppearances(prisma, internalSeasonId),
    matchParticipation: (internalSeasonId) => readMatchParticipation(prisma, internalSeasonId),
    datedMemberships: (internalSeasonId) => readDatedMemberships(prisma, internalSeasonId),
  };
}

export async function readPremierLeagueSeasonByName(prisma: PrismaClient, seasonName: string): Promise<SeasonResolution> {
  return readPremierLeagueSeason(prisma, seasonName);
}

export async function readSeasonFixtures(prisma: PrismaClient, internalSeasonId: string): Promise<SeasonFixture[]> {
  return readFixtures(prisma, internalSeasonId);
}

async function readPremierLeagueSeason(prisma: PrismaClient, seasonName: string): Promise<SeasonResolution> {
  const seasons = await prisma.season.findMany({
    where: { name: seasonName, competition: { name: "Premier League", country: "England" } },
    select: {
      id: true,
      competition: { select: { type: true } },
      mappings: {
        where: { entityType: "SEASON", dataSource: { identifier: "footystats" } },
        select: { externalId: true },
      },
    },
  });
  const leagues = seasons.filter((season) => season.competition.type === "LEAGUE");
  const pool = leagues.length > 0 ? leagues : seasons;
  if (pool.length === 0) {
    return { status: "MISSING", reason: `Premier League ${seasonName} is not in the database.` };
  }
  if (pool.length > 1) {
    return { status: "AMBIGUOUS", reason: `More than one Premier League ${seasonName} season row was found.` };
  }
  const season = pool[0];
  if (!season || season.mappings.length !== 1) {
    return {
      status: season && season.mappings.length === 0 ? "MISSING" : "AMBIGUOUS",
      reason: `The FootyStats season id for Premier League ${seasonName} is missing or not unique.`,
    };
  }
  const externalId = season.mappings[0]?.externalId;
  if (!externalId) {
    return { status: "MISSING", reason: `The FootyStats season id for Premier League ${seasonName} is empty.` };
  }
  const resolved: PremierLeagueSeasonRef = {
    competitionName: "Premier League",
    country: "England",
    seasonName,
    providerSeasonId: externalId,
    internalSeasonId: season.id,
  };
  return { status: "FOUND", season: resolved };
}

async function readCurrentObservation(prisma: PrismaClient, season: PremierLeagueSeasonRef): Promise<StoredCurrentObservation> {
  const [statistics, otherProvenanceRowsLeftUntouched, checkpoints] = await Promise.all([
    prisma.playerSeasonStatistics.findMany({
      where: { seasonId: season.internalSeasonId, provenance: "CURRENT_OBSERVATION" },
      select: {
        playerId: true,
        appearances: true,
        minutesPlayed: true,
        minutesHome: true,
        minutesAway: true,
        goals: true,
        assists: true,
        yellowCards: true,
        redCards: true,
        cleanSheets: true,
        goalsConceded: true,
        lastMatchAt: true,
        additionalMetrics: true,
        fetchedAt: true,
        firstObservedAt: true,
        publishedAt: true,
        rawChecksum: true,
        player: {
          select: {
            mappings: {
              where: { entityType: "PLAYER", dataSource: { identifier: "footystats" } },
              select: { externalId: true },
            },
            memberships: {
              where: { seasonId: season.internalSeasonId },
              select: { externalTeamId: true, membershipKind: true },
            },
          },
        },
      },
    }),
    prisma.playerSeasonStatistics.count({
      where: { seasonId: season.internalSeasonId, provenance: { not: "CURRENT_OBSERVATION" } },
    }),
    prisma.historicalImportCheckpoint.findMany({
      where: {
        category: "PLAYER_STATISTICS",
        seasonExternalId: season.providerSeasonId,
        competitionName: "Premier League",
        competitionCountry: "England",
        seasonName: "2026/2027",
        dataSource: { identifier: "footystats" },
      },
      select: { status: true, pagesCompleted: true, pagesExpected: true },
    }),
  ]);
  const rows: CurrentStatisticRow[] = [];
  const identityMismatches: string[] = [];
  for (const statistic of statistics) {
    const externalIds = [...new Set(statistic.player.mappings.map((mapping) => mapping.externalId))];
    const externalPlayerId = externalIds.length === 1 ? externalIds[0] : null;
    if (!externalPlayerId) {
      identityMismatches.push(`${statistic.playerId}:provider_player_id_not_unique`);
      continue;
    }
    const primaryClubs = statistic.player.memberships.filter((membership) => membership.membershipKind !== "LOAN");
    if (primaryClubs.length > 1) {
      identityMismatches.push(`${externalPlayerId}:multiple_primary_clubs`);
    }
    rows.push({
      externalPlayerId,
      fetchedAt: statistic.fetchedAt.toISOString(),
      firstObservedAt: statistic.firstObservedAt.toISOString(),
      publishedAt: statistic.publishedAt?.toISOString() ?? null,
      rawChecksum: statistic.rawChecksum,
      player: playerFromStatistic(externalPlayerId, statistic),
    });
  }
  const chosen = selectCurrentRows(rows, CURRENT_OBSERVATION_COLLECTION_DATE);
  const rawPayloads = await readRawPayloads(prisma, season.providerSeasonId, chosen.selected);
  const players: ExperimentPlayer[] = [];
  let missingPlayerIds = 0;
  for (const row of chosen.selected) {
    const raw = rawPayloads.get(`${season.providerSeasonId}:${row.externalPlayerId}:${row.rawChecksum}`);
    if (raw === undefined) {
      players.push(row.player);
      continue;
    }
    const parsed = playerFromProviderRecord(raw, "RAW_PAYLOAD");
    if (!parsed.player) {
      missingPlayerIds += 1;
      continue;
    }
    if (parsed.player.externalPlayerId !== row.externalPlayerId) {
      identityMismatches.push(`${row.externalPlayerId}->${parsed.player.externalPlayerId}`);
    }
    players.push(parsed.player);
  }
  const completed = checkpoints.find(
    (checkpoint) => checkpoint.status === "COMPLETED" && checkpoint.pagesExpected !== null && checkpoint.pagesCompleted === checkpoint.pagesExpected,
  );
  const pagesExpected = completed?.pagesExpected ?? checkpoints.find((checkpoint) => checkpoint.pagesExpected !== null)?.pagesExpected ?? null;
  const pagesCompleted = completed?.pagesCompleted ?? checkpoints.find((checkpoint) => checkpoint.pagesExpected !== null)?.pagesCompleted ?? null;
  const fetchedTimes = chosen.selected.map((row) => row.fetchedAt).sort();
  const observedTimes = chosen.selected.map((row) => row.firstObservedAt).sort();
  return {
    snapshot:
      players.length === 0 && missingPlayerIds === 0 && identityMismatches.length === 0
        ? null
        : buildStoredCurrentSnapshot({
            players,
            missingPlayerIds,
            duplicatePlayerIds: [],
            identityMismatches,
            fetchedAt: fetchedTimes.at(-1) ?? null,
            firstObservedAt: observedTimes[0] ?? null,
            publishedAt: chosen.selected.find((row) => row.publishedAt)?.publishedAt ?? null,
            pagesCompleted,
            pagesExpected,
            checkpointComplete: completed !== undefined,
          }),
    collectionDate: CURRENT_OBSERVATION_COLLECTION_DATE,
    playersOnCollectionDate: chosen.onDate,
    playersFromOtherObservationDates: chosen.otherDates,
    otherProvenanceRowsLeftUntouched,
    reclassifiedCurrentObservations: 0,
    timestampRewrites: 0,
  };
}

async function readRawPayloads(
  prisma: PrismaClient,
  providerSeasonId: string,
  rows: CurrentStatisticRow[],
): Promise<Map<string, unknown>> {
  if (rows.length === 0) {
    return new Map();
  }
  const raws = await prisma.rawProviderRecord.findMany({
    where: {
      category: "PLAYER",
      dataSource: { identifier: "footystats" },
      externalId: { in: rows.map((row) => `${providerSeasonId}:${row.externalPlayerId}`) },
      checksum: { in: rows.map((row) => row.rawChecksum) },
    },
    select: { externalId: true, checksum: true, payload: true },
  });
  return new Map(raws.map((raw) => [`${raw.externalId}:${raw.checksum}`, raw.payload]));
}

async function readFixtures(prisma: PrismaClient, internalSeasonId: string): Promise<SeasonFixture[]> {
  const matches = await prisma.match.findMany({
    where: { seasonId: internalSeasonId },
    select: {
      kickoffTime: true,
      status: true,
      mappings: {
        where: { entityType: "MATCH", dataSource: { identifier: "footystats" } },
        select: { externalId: true },
        take: 1,
      },
      homeTeam: {
        select: {
          mappings: {
            where: { entityType: "TEAM", dataSource: { identifier: "footystats" } },
            select: { externalId: true },
          },
        },
      },
      awayTeam: {
        select: {
          mappings: {
            where: { entityType: "TEAM", dataSource: { identifier: "footystats" } },
            select: { externalId: true },
          },
        },
      },
    },
  });
  return matches.map((match) => ({
    kickoffTime: match.kickoffTime.toISOString(),
    status: match.status,
    providerMatchId: match.mappings[0]?.externalId ?? null,
    homeTeamExternalId: soleExternalId(match.homeTeam.mappings),
    awayTeamExternalId: soleExternalId(match.awayTeam.mappings),
  }));
}

async function readMatchParticipation(prisma: PrismaClient, internalSeasonId: string): Promise<PlayerMatchEvidence[]> {
  const rows = await prisma.playerMatchStatistics.findMany({
    where: { match: { seasonId: internalSeasonId }, dataSource: { identifier: "footystats" } },
    select: {
      minutesPlayed: true,
      goals: true,
      assists: true,
      yellowCards: true,
      redCards: true,
      match: { select: { kickoffTime: true } },
      team: {
        select: {
          mappings: {
            where: { entityType: "TEAM", dataSource: { identifier: "footystats" } },
            select: { externalId: true },
          },
        },
      },
      player: {
        select: {
          mappings: {
            where: { entityType: "PLAYER", dataSource: { identifier: "footystats" } },
            select: { externalId: true },
          },
        },
      },
    },
  });
  const evidence: PlayerMatchEvidence[] = [];
  for (const row of rows) {
    const externalPlayerId = soleExternalId(row.player.mappings);
    if (!externalPlayerId) {
      continue;
    }
    evidence.push({
      externalPlayerId,
      kickoffTime: row.match.kickoffTime.toISOString(),
      teamExternalId: soleExternalId(row.team.mappings),
      minutesPlayed: row.minutesPlayed,
      goals: row.goals,
      assists: row.assists,
      yellowCards: row.yellowCards,
      redCards: row.redCards,
    });
  }
  return evidence;
}

async function readDatedMemberships(prisma: PrismaClient, internalSeasonId: string): Promise<DatedMembership[]> {
  const rows = await prisma.playerTeamMembership.findMany({
    where: { seasonId: internalSeasonId, dataSource: { identifier: "footystats" } },
    select: {
      externalTeamId: true,
      membershipKind: true,
      validFrom: true,
      validTo: true,
      boundariesKnown: true,
      player: {
        select: {
          mappings: {
            where: { entityType: "PLAYER", dataSource: { identifier: "footystats" } },
            select: { externalId: true },
          },
        },
      },
    },
  });
  const memberships: DatedMembership[] = [];
  for (const row of rows) {
    const externalPlayerId = soleExternalId(row.player.mappings);
    if (!externalPlayerId) {
      continue;
    }
    memberships.push({
      externalPlayerId,
      externalTeamId: row.externalTeamId,
      membershipKind: row.membershipKind,
      validFrom: row.validFrom?.toISOString() ?? null,
      validTo: row.validTo?.toISOString() ?? null,
      boundariesKnown: row.boundariesKnown,
    });
  }
  return memberships;
}

function soleExternalId(mappings: Array<{ externalId: string }>): string | null {
  const ids = [...new Set(mappings.map((mapping) => mapping.externalId))];
  return ids.length === 1 ? ids[0] ?? null : null;
}

async function readFirstAppearances(prisma: PrismaClient, internalSeasonId: string): Promise<FirstAppearance[]> {
  const rows = await prisma.playerMatchStatistics.findMany({
    where: { match: { seasonId: internalSeasonId } },
    select: { playerId: true, match: { select: { kickoffTime: true } } },
  });
  const earliest = new Map<string, Date>();
  for (const row of rows) {
    const current = earliest.get(row.playerId);
    if (!current || row.match.kickoffTime < current) {
      earliest.set(row.playerId, row.match.kickoffTime);
    }
  }
  if (earliest.size === 0) {
    return [];
  }
  const mappings = await prisma.providerEntityMapping.findMany({
    where: { entityType: "PLAYER", dataSource: { identifier: "footystats" }, playerId: { in: [...earliest.keys()] } },
    select: { playerId: true, externalId: true },
  });
  const externalByPlayer = new Map<string, string | null>();
  for (const mapping of mappings) {
    if (!mapping.playerId) {
      continue;
    }
    const existing = externalByPlayer.get(mapping.playerId);
    if (existing === undefined) {
      externalByPlayer.set(mapping.playerId, mapping.externalId);
    } else if (existing !== mapping.externalId) {
      externalByPlayer.set(mapping.playerId, null);
    }
  }
  const appearances: FirstAppearance[] = [];
  for (const [playerId, kickoff] of earliest) {
    const externalPlayerId = externalByPlayer.get(playerId);
    if (!externalPlayerId) {
      continue;
    }
    appearances.push({ externalPlayerId, firstKickoff: kickoff.toISOString() });
  }
  return appearances;
}

function playerFromStatistic(
  externalPlayerId: string,
  statistic: {
    appearances: number | null;
    minutesPlayed: number | null;
    minutesHome: number | null;
    minutesAway: number | null;
    goals: number | null;
    assists: number | null;
    yellowCards: number | null;
    redCards: number | null;
    cleanSheets: number | null;
    goalsConceded: number | null;
    lastMatchAt: Date | null;
    additionalMetrics: unknown;
    player: { memberships: Array<{ externalTeamId: string; membershipKind: "CONTRACT" | "LOAN" | "UNKNOWN" }> };
  },
): ExperimentPlayer {
  const primary = statistic.player.memberships.find((membership) => membership.membershipKind !== "LOAN");
  const loan = statistic.player.memberships.find((membership) => membership.membershipKind === "LOAN");
  return {
    externalPlayerId,
    appearances: statistic.appearances,
    minutesPlayed: statistic.minutesPlayed,
    minutesHome: statistic.minutesHome,
    minutesAway: statistic.minutesAway,
    goals: statistic.goals,
    assists: statistic.assists,
    yellowCards: statistic.yellowCards,
    redCards: statistic.redCards,
    cleanSheets: statistic.cleanSheets,
    goalsConceded: statistic.goalsConceded,
    lastMatchAt: statistic.lastMatchAt?.toISOString() ?? null,
    lastMatchTimestampInvalid: false,
    clubTeamId: primary?.externalTeamId ?? null,
    loanTeamId: loan?.externalTeamId ?? null,
    detailedKeys: detailedKeys(statistic.additionalMetrics),
    issues: [],
    observationSource: "NORMALIZED_COLUMNS",
  };
}

function detailedKeys(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return [];
  }
  const detailed = (value as Record<string, unknown>).detailed;
  if (!detailed || typeof detailed !== "object" || Array.isArray(detailed)) {
    return [];
  }
  return Object.keys(detailed).sort();
}
