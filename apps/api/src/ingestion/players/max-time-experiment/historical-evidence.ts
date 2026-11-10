import type { PrismaClient } from "@football-analytics/database";
import { Prisma } from "@football-analytics/database";

export interface MatchLevelEvidenceCounts {
  playerMatchRows: number;
  lineupRows: number;
  minutesRows: number;
  goalRows: number;
  assistRows: number;
  substitutionRows: number;
  datedMemberships: number;
  rawMatchPayloads: number;
  rawMatchPayloadsWithPlayerFields: number;
  playerSeasonRows: number;
}

export type EvidenceAvailability = "UNAVAILABLE" | "PRESENT";

export interface MatchLevelEvidence {
  playerMatchRows: number;
  startingLineups: EvidenceAvailability;
  appearances: EvidenceAvailability;
  minutesPlayed: EvidenceAvailability;
  goals: EvidenceAvailability;
  assists: EvidenceAvailability;
  substitutions: EvidenceAvailability;
  matchSpecificStatistics: EvidenceAvailability;
  datedMemberships: number;
  rawMatchPayloads: number;
  rawMatchPayloadsWithPlayerFields: number;
  playerSeasonRows: number;
  limitation: string | null;
}

export function classifyMatchLevelEvidence(counts: MatchLevelEvidenceCounts): MatchLevelEvidence {
  const rows = counts.playerMatchRows;
  const present = (count: number): EvidenceAvailability => (rows > 0 && count > 0 ? "PRESENT" : "UNAVAILABLE");
  const startingLineups = present(counts.lineupRows);
  const minutesPlayed = present(counts.minutesRows);
  const goals = present(counts.goalRows);
  const assists = present(counts.assistRows);
  const substitutions = present(counts.substitutionRows);
  const appearances = rows > 0 ? "PRESENT" : "UNAVAILABLE";
  const matchSpecificStatistics =
    minutesPlayed === "PRESENT" || goals === "PRESENT" || assists === "PRESENT" || substitutions === "PRESENT"
      ? "PRESENT"
      : "UNAVAILABLE";
  const unavailable =
    startingLineups === "UNAVAILABLE" &&
    appearances === "UNAVAILABLE" &&
    minutesPlayed === "UNAVAILABLE" &&
    goals === "UNAVAILABLE" &&
    assists === "UNAVAILABLE" &&
    substitutions === "UNAVAILABLE" &&
    matchSpecificStatistics === "UNAVAILABLE";
  return {
    playerMatchRows: rows,
    startingLineups,
    appearances,
    minutesPlayed,
    goals,
    assists,
    substitutions,
    matchSpecificStatistics,
    datedMemberships: counts.datedMemberships,
    rawMatchPayloads: counts.rawMatchPayloads,
    rawMatchPayloadsWithPlayerFields: counts.rawMatchPayloadsWithPlayerFields,
    playerSeasonRows: counts.playerSeasonRows,
    limitation: unavailable
      ? "Stored matches and raw match payloads do not identify a player appearance, lineup, minutes, goal, assist, or substitution. Fixture kickoffs are not player participation, and a current club is not historical membership."
      : null,
  };
}

export async function loadMatchLevelEvidence(prisma: PrismaClient, internalSeasonId: string): Promise<MatchLevelEvidence> {
  const [playerMatchRows, lineupRows, minutesRows, goalRows, assistRows, substitutionRows, datedMemberships, playerSeasonRows, raw] =
    await Promise.all([
      prisma.playerMatchStatistics.count({ where: { match: { seasonId: internalSeasonId } } }),
      prisma.playerMatchStatistics.count({ where: { match: { seasonId: internalSeasonId }, lineupRole: { not: null } } }),
      prisma.playerMatchStatistics.count({ where: { match: { seasonId: internalSeasonId }, minutesPlayed: { not: null } } }),
      prisma.playerMatchStatistics.count({ where: { match: { seasonId: internalSeasonId }, goals: { not: null } } }),
      prisma.playerMatchStatistics.count({ where: { match: { seasonId: internalSeasonId }, assists: { not: null } } }),
      prisma.playerMatchStatistics.count({
        where: {
          match: { seasonId: internalSeasonId },
          OR: [{ substitutedInMinute: { not: null } }, { substitutedOutMinute: { not: null } }],
        },
      }),
      prisma.playerTeamMembership.count({ where: { seasonId: internalSeasonId, boundariesKnown: true } }),
      prisma.playerSeasonStatistics.count({ where: { seasonId: internalSeasonId } }),
      prisma.$queryRaw<Array<{ payloads: number; with_player_fields: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS payloads,
               COUNT(*) FILTER (
                 WHERE r.payload ? 'lineups'
                    OR r.payload ? 'bench'
                    OR r.payload ? 'lineup'
                    OR r.payload ? 'players'
                    OR r.payload ? 'player_stats'
                    OR r.payload ? 'starting_xi'
                    OR r.payload ? 'home_players'
                    OR r.payload ? 'away_players'
                    OR r.payload ? 'substitutions'
                    OR r.payload ? 'appearances'
               )::int AS with_player_fields
        FROM "RawProviderRecord" r
        JOIN "ProviderEntityMapping" m
          ON m."externalId" = r."externalId" AND m."entityType" = 'MATCH'
        JOIN "Match" match ON match.id = m."matchId"
        WHERE match."seasonId" = ${internalSeasonId}::uuid
          AND r.category = 'MATCH'
      `),
    ]);
  return classifyMatchLevelEvidence({
    playerMatchRows,
    lineupRows,
    minutesRows,
    goalRows,
    assistRows,
    substitutionRows,
    datedMemberships,
    rawMatchPayloads: raw[0]?.payloads ?? 0,
    rawMatchPayloadsWithPlayerFields: raw[0]?.with_player_fields ?? 0,
    playerSeasonRows,
  });
}
