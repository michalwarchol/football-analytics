import { Prisma, type PrismaClient } from "@football-analytics/database";

export interface CupSeasonCoverage {
  competitionName: string;
  country: string;
  category: string;
  seasonName: string;
  discoveredMatches: number;
  importedMatches: number;
  completedMatches: number;
  matchesWithTargetLeagueClubs: number;
  reliableKickoffMatches: number;
  reliableRegulationScoreMatches: number;
  matchesWithXg: number;
  matchesWithXga: number;
  matchesWithShots: number;
  reliableExtraTimeMatches: number;
  neutralVenueMatches: number;
  unknownScoreMatches: number;
  coverageClaim: "NOT_IMPORTED" | "PARTIAL" | "PROVIDER_SEASON_PRESENT";
  note: string;
}

export interface TargetTeamSeasonCoverage {
  teamId: string;
  teamName: string;
  leagueName: string;
  seasonName: string;
  cupMatches: number;
}

export interface CupCoverageReport {
  provider: "footystats";
  generatedAt: string;
  claim: string;
  seasons: CupSeasonCoverage[];
  targetTeams: TargetTeamSeasonCoverage[];
}

const CUP_CATEGORIES = Prisma.join([
  "DOMESTIC_CUP",
  "DOMESTIC_LEAGUE_CUP",
  "EUROPEAN_CUP",
  "EUROPEAN_QUALIFICATION",
  "DOMESTIC_SUPER_CUP",
]);

export async function buildCupCoverageReport(prisma: PrismaClient, generatedAt = new Date().toISOString()): Promise<CupCoverageReport> {
  const seasons = await prisma.$queryRaw<CupSeasonCoverage[]>(Prisma.sql`
    WITH league_teams AS (
      SELECT DISTINCT team_id FROM (
        SELECT league_match."homeTeamId" AS team_id
        FROM "Match" league_match
        JOIN "Season" league_season ON league_season.id = league_match."seasonId"
        JOIN "Competition" league ON league.id = league_season."competitionId"
        WHERE league.category = 'DOMESTIC_LEAGUE'
        UNION
        SELECT league_match."awayTeamId"
        FROM "Match" league_match
        JOIN "Season" league_season ON league_season.id = league_match."seasonId"
        JOIN "Competition" league ON league.id = league_season."competitionId"
        WHERE league.category = 'DOMESTIC_LEAGUE'
      ) teams
    )
    SELECT
      c.name AS "competitionName",
      c.country AS country,
      c.category::text AS category,
      s.name AS "seasonName",
      COUNT(DISTINCT m.id)::int AS "discoveredMatches",
      COUNT(DISTINCT m.id)::int AS "importedMatches",
      COUNT(DISTINCT m.id) FILTER (WHERE m.status = 'FINISHED')::int AS "completedMatches",
      COUNT(DISTINCT m.id) FILTER (
        WHERE m."homeTeamId" IN (SELECT team_id FROM league_teams)
           OR m."awayTeamId" IN (SELECT team_id FROM league_teams)
      )::int AS "matchesWithTargetLeagueClubs",
      COUNT(DISTINCT m.id) FILTER (WHERE m."kickoffPrecision" = 'INSTANT')::int AS "reliableKickoffMatches",
      COUNT(DISTINCT m.id) FILTER (
        WHERE m."scoreSemantics" IN ('REGULATION', 'AFTER_EXTRA_TIME', 'SHOOTOUT')
          AND m."homeGoals" IS NOT NULL
          AND m."awayGoals" IS NOT NULL
      )::int AS "reliableRegulationScoreMatches",
      COUNT(DISTINCT m.id) FILTER (WHERE ms."xG" IS NOT NULL)::int AS "matchesWithXg",
      COUNT(DISTINCT m.id) FILTER (WHERE ms."xGA" IS NOT NULL)::int AS "matchesWithXga",
      COUNT(DISTINCT m.id) FILTER (WHERE ms.shots IS NOT NULL)::int AS "matchesWithShots",
      COUNT(DISTINCT m.id) FILTER (WHERE m."extraTimeMinutes" IS NOT NULL OR m."scoreSemantics" = 'AFTER_EXTRA_TIME')::int AS "reliableExtraTimeMatches",
      COUNT(DISTINCT m.id) FILTER (WHERE m."neutralVenue" IS TRUE OR m."noHomeAway" IS TRUE)::int AS "neutralVenueMatches",
      COUNT(DISTINCT m.id) FILTER (WHERE m."scoreSemantics" = 'UNKNOWN' OR m."scoreSemantics" IS NULL)::int AS "unknownScoreMatches"
    FROM "Match" m
    JOIN "Season" s ON s.id = m."seasonId"
    JOIN "Competition" c ON c.id = s."competitionId"
    LEFT JOIN "MatchStatistics" ms ON ms."matchId" = m.id
    WHERE c.category::text IN (${CUP_CATEGORIES})
    GROUP BY c.name, c.country, c.category, s.name
    ORDER BY c.country, c.name, s.name
  `);

  const annotated = seasons.map((row) => {
    const imported = Number(row.importedMatches);
    return {
      ...row,
      discoveredMatches: Number(row.discoveredMatches),
      importedMatches: imported,
      completedMatches: Number(row.completedMatches),
      matchesWithTargetLeagueClubs: Number(row.matchesWithTargetLeagueClubs),
      reliableKickoffMatches: Number(row.reliableKickoffMatches),
      reliableRegulationScoreMatches: Number(row.reliableRegulationScoreMatches),
      matchesWithXg: Number(row.matchesWithXg),
      matchesWithXga: Number(row.matchesWithXga),
      matchesWithShots: Number(row.matchesWithShots),
      reliableExtraTimeMatches: Number(row.reliableExtraTimeMatches),
      neutralVenueMatches: Number(row.neutralVenueMatches),
      unknownScoreMatches: Number(row.unknownScoreMatches),
      coverageClaim: imported > 0 ? ("PARTIAL" as const) : ("NOT_IMPORTED" as const),
      note: "Stored cup rows are not evidence that every tie, replay, or lower-division club is present. Provider totals are not assumed.",
    };
  });

  const targetTeams = await prisma.$queryRaw<TargetTeamSeasonCoverage[]>(Prisma.sql`
    WITH league_teams AS (
      SELECT DISTINCT team_id, league_name FROM (
        SELECT m."homeTeamId" AS team_id, c.name AS league_name
        FROM "Match" m
        JOIN "Season" s ON s.id = m."seasonId"
        JOIN "Competition" c ON c.id = s."competitionId"
        WHERE c.category = 'DOMESTIC_LEAGUE'
        UNION
        SELECT m."awayTeamId", c.name
        FROM "Match" m
        JOIN "Season" s ON s.id = m."seasonId"
        JOIN "Competition" c ON c.id = s."competitionId"
        WHERE c.category = 'DOMESTIC_LEAGUE'
      ) teams
    )
    SELECT
      t.id AS "teamId",
      t.name AS "teamName",
      lt.league_name AS "leagueName",
      s.name AS "seasonName",
      COUNT(*)::int AS "cupMatches"
    FROM league_teams lt
    JOIN "Team" t ON t.id = lt.team_id
    JOIN "Match" m ON m."homeTeamId" = lt.team_id OR m."awayTeamId" = lt.team_id
    JOIN "Season" s ON s.id = m."seasonId"
    JOIN "Competition" c ON c.id = s."competitionId"
    WHERE c.category::text IN (${CUP_CATEGORIES})
    GROUP BY t.id, t.name, lt.league_name, s.name
    ORDER BY lt.league_name, t.name, s.name
  `);

  return {
    provider: "footystats",
    generatedAt,
    claim:
      "A non-zero cup count means those fixtures were stored. It does not mean the season, the competition, or a club's full schedule is complete.",
    seasons: annotated,
    targetTeams: targetTeams.map((row) => ({ ...row, cupMatches: Number(row.cupMatches) })),
  };
}
