import { Prisma, type PrismaClient } from "@football-analytics/database";
import type { SeasonDiscoveryManifest } from "./discovery.js";

export type CoverageStatus = "COMPLETE" | "COMPLETE_WITH_LIMITATIONS" | "PARTIAL" | "FAILED" | "NOT_IMPORTED";

export type StatisticSupport = "PROVIDED" | "UNSUPPORTED_OR_ABSENT";

export interface SeasonCoverage {
  competitionName: string;
  country: string;
  seasonName: string;
  importedMatches: number;
  expectedMatches: number | null;
  finishedMatches: number;
  reliableKickoffMatches: number;
  completeResultMatches: number;
  matchesWithXg: number;
  matchesWithXga: number;
  matchesWithShots: number;
  matchesWithShotsOnTarget: number;
  matchesWithCorners: number;
  matchesWithExplicitZeroXg: number;
  matchesWithPlayerStatistics: number;
  matchesWithOdds: number;
  oddsRecords: number;
  verifiedOddsCaptureRecords: number;
  xgSupport: StatisticSupport;
  shotsSupport: StatisticSupport;
  checkpointStatus: "PENDING" | "RUNNING" | "PARTIAL" | "COMPLETED" | "FAILED" | null;
  status: CoverageStatus;
  reasons: string[];
  percentages: {
    results: number | null;
    reliableKickoff: number | null;
    xg: number | null;
    xga: number | null;
    shots: number | null;
    shotsOnTarget: number | null;
    corners: number | null;
    playerStatistics: number | null;
    matchesWithOdds: number | null;
    verifiedOddsCapture: number | null;
  };
}

export interface CoverageReport {
  provider: "footystats";
  generatedAt: string;
  statusMeaning: Record<CoverageStatus, string>;
  seasons: SeasonCoverage[];
}

export const COVERAGE_STATUS_MEANING: Record<CoverageStatus, string> = {
  COMPLETE:
    "Every imported match is finished, has an instant kickoff and a complete score, the provider total matches the imported count, and both teams have xG, xGA, shots, shots on target, and corners. Bookmaker rows, when present, all have a provider capture timestamp.",
  COMPLETE_WITH_LIMITATIONS:
    "Core match results and the requested match statistics are present, but a limitation remains. Typical limitations are an unknown provider total, bookmaker prices without a capture timestamp, or no odds rows. This is not a claim that every optional feed was verified.",
  PARTIAL:
    "Some matches or statistics are missing, the imported count differs from a known provider total, a match is not finished, or the latest checkpoint is only partial. Matching an expected match count alone is not enough.",
  FAILED: "The latest import attempt failed and no match rows are stored for the season.",
  NOT_IMPORTED: "No match rows are stored and there is no failed checkpoint.",
};

interface CoverageFacts {
  competitionName: string;
  country: string;
  seasonName: string;
  importedMatches: number;
  expectedMatches: number | null;
  finishedMatches: number;
  reliableKickoffMatches: number;
  completeResultMatches: number;
  matchesWithXg: number;
  matchesWithXga: number;
  matchesWithShots: number;
  matchesWithShotsOnTarget: number;
  matchesWithCorners: number;
  matchesWithExplicitZeroXg: number;
  matchesWithPlayerStatistics: number;
  matchesWithOdds: number;
  oddsRecords: number;
  verifiedOddsCaptureRecords: number;
  checkpointStatus: SeasonCoverage["checkpointStatus"];
}

export function classifySeasonCoverage(facts: CoverageFacts): SeasonCoverage {
  const finishedDenominator = facts.finishedMatches > 0 ? facts.finishedMatches : null;
  const importedDenominator = facts.importedMatches > 0 ? facts.importedMatches : null;
  const percentages = {
    results: percent(facts.completeResultMatches, importedDenominator),
    reliableKickoff: percent(facts.reliableKickoffMatches, importedDenominator),
    xg: percent(facts.matchesWithXg, finishedDenominator),
    xga: percent(facts.matchesWithXga, finishedDenominator),
    shots: percent(facts.matchesWithShots, finishedDenominator),
    shotsOnTarget: percent(facts.matchesWithShotsOnTarget, finishedDenominator),
    corners: percent(facts.matchesWithCorners, finishedDenominator),
    playerStatistics: percent(facts.matchesWithPlayerStatistics, importedDenominator),
    matchesWithOdds: percent(facts.matchesWithOdds, importedDenominator),
    verifiedOddsCapture: percent(facts.verifiedOddsCaptureRecords, facts.oddsRecords > 0 ? facts.oddsRecords : null),
  };
  const xgSupport: StatisticSupport =
    facts.finishedMatches > 0 && facts.matchesWithXg === 0 ? "UNSUPPORTED_OR_ABSENT" : "PROVIDED";
  const shotsSupport: StatisticSupport =
    facts.finishedMatches > 0 && facts.matchesWithShots === 0 ? "UNSUPPORTED_OR_ABSENT" : "PROVIDED";
  const reasons: string[] = [];
  let status: CoverageStatus;

  if (facts.importedMatches === 0 && facts.checkpointStatus === "FAILED") {
    status = "FAILED";
    reasons.push("The latest checkpoint failed and no matches were stored.");
  } else if (facts.importedMatches === 0) {
    status = "NOT_IMPORTED";
    reasons.push("No matches are stored for this season.");
  } else {
    const gaps: string[] = [];
    if (facts.expectedMatches !== null && facts.importedMatches !== facts.expectedMatches) {
      gaps.push(`Imported ${facts.importedMatches} matches and the provider total is ${facts.expectedMatches}.`);
    }
    if (facts.finishedMatches !== facts.importedMatches) {
      gaps.push("Not every imported match is finished.");
    }
    if (facts.completeResultMatches !== facts.importedMatches) {
      gaps.push("Not every imported match has both scores.");
    }
    if (facts.reliableKickoffMatches !== facts.importedMatches) {
      gaps.push("Not every kickoff is an INSTANT timestamp.");
    }
    if (facts.finishedMatches > 0 && facts.matchesWithXg !== facts.finishedMatches) {
      gaps.push("xG is missing for at least one finished match. A missing value is not stored as zero.");
    }
    if (facts.finishedMatches > 0 && facts.matchesWithXga !== facts.finishedMatches) {
      gaps.push("xGA is missing for at least one finished match.");
    }
    if (facts.finishedMatches > 0 && facts.matchesWithShots !== facts.finishedMatches) {
      gaps.push("Shots are missing for at least one finished match.");
    }
    if (facts.finishedMatches > 0 && facts.matchesWithShotsOnTarget !== facts.finishedMatches) {
      gaps.push("Shots on target are missing for at least one finished match.");
    }
    if (facts.finishedMatches > 0 && facts.matchesWithCorners !== facts.finishedMatches) {
      gaps.push("Corners are missing for at least one finished match.");
    }
    if (facts.checkpointStatus === "FAILED" || facts.checkpointStatus === "PARTIAL" || facts.checkpointStatus === "RUNNING") {
      gaps.push(`The latest checkpoint status is ${facts.checkpointStatus}.`);
    }
    if (gaps.length > 0) {
      status = "PARTIAL";
      reasons.push(...gaps);
    } else {
      const limitations: string[] = [];
      if (facts.expectedMatches === null) {
        limitations.push("The provider total for this season was not stored, so the match count is not confirmed.");
      }
      if (facts.oddsRecords === 0) {
        limitations.push("No bookmaker odds are stored.");
      } else if (facts.verifiedOddsCaptureRecords !== facts.oddsRecords) {
        limitations.push(
          "At least one bookmaker price has no provider capture timestamp. capturedAt is then the local observation time.",
        );
      }
      if (limitations.length > 0) {
        status = "COMPLETE_WITH_LIMITATIONS";
        reasons.push(...limitations);
      } else {
        status = "COMPLETE";
        reasons.push("Results, kickoffs, core match statistics, the provider total, and odds capture timestamps are complete.");
      }
    }
  }

  if (facts.matchesWithExplicitZeroXg > 0 && facts.importedMatches > 0) {
    reasons.push(
      `${facts.matchesWithExplicitZeroXg} matches contain an explicit xG of zero. That zero is present data, not a missing value.`,
    );
  }
  if (facts.matchesWithPlayerStatistics === 0 && facts.importedMatches > 0 && status !== "FAILED") {
    reasons.push("No player statistics are stored. Player statistics are reported and are not required for this status.");
  }

  return {
    ...facts,
    xgSupport,
    shotsSupport,
    status,
    reasons,
    percentages,
  };
}

export function formatCoverageReport(report: CoverageReport): string {
  const lines: string[] = [
    "FootyStats data coverage",
    "",
    "Statuses:",
    ...Object.entries(report.statusMeaning).map(([status, meaning]) => `- ${status}: ${meaning}`),
    "",
  ];
  if (report.seasons.length === 0) {
    lines.push("No seasons are stored.");
    return lines.join("\n");
  }
  for (const season of report.seasons) {
    lines.push(`Competition: ${season.competitionName}`);
    lines.push(`Country: ${season.country}`);
    lines.push(`Season: ${season.seasonName}`);
    lines.push("");
    lines.push(`Matches: ${season.importedMatches}`);
    lines.push(`Expected matches: ${season.expectedMatches === null ? "unknown" : season.expectedMatches}`);
    lines.push(`Finished matches: ${season.finishedMatches}`);
    lines.push(`Results coverage: ${formatPercent(season.percentages.results)}`);
    lines.push(`Reliable kickoff timestamps: ${formatPercent(season.percentages.reliableKickoff)}`);
    lines.push(`xG coverage: ${formatPercent(season.percentages.xg)} (${season.xgSupport})`);
    lines.push(`xGA coverage: ${formatPercent(season.percentages.xga)}`);
    lines.push(`Shots coverage: ${formatPercent(season.percentages.shots)} (${season.shotsSupport})`);
    lines.push(`Shots on target coverage: ${formatPercent(season.percentages.shotsOnTarget)}`);
    lines.push(`Corners coverage: ${formatPercent(season.percentages.corners)}`);
    lines.push(`Player statistics coverage: ${formatPercent(season.percentages.playerStatistics)}`);
    lines.push(`Explicit zero xG matches: ${season.matchesWithExplicitZeroXg}`);
    lines.push("");
    lines.push("Historical odds:");
    lines.push(`  Records: ${season.oddsRecords}`);
    lines.push(`  Matches with odds: ${formatPercent(season.percentages.matchesWithOdds)}`);
    lines.push(`  Verified capture timestamps: ${formatPercent(season.percentages.verifiedOddsCapture)}`);
    lines.push("");
    lines.push(`Status: ${season.status}`);
    for (const reason of season.reasons) {
      lines.push(`- ${reason}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd() + "\n";
}

export async function buildCoverageReport(
  prisma: PrismaClient,
  input: { manifest?: SeasonDiscoveryManifest | null; generatedAt?: string } = {},
): Promise<CoverageReport> {
  const rows = await prisma.$queryRaw<RawCoverageRow[]>(Prisma.sql`
    WITH match_stats AS (
      SELECT
        ms."matchId" AS match_id,
        COUNT(*) FILTER (WHERE ms."xG" IS NOT NULL)::int AS xg_present,
        COUNT(*) FILTER (WHERE ms."xG" = 0)::int AS xg_zero,
        COUNT(*) FILTER (WHERE ms."xGA" IS NOT NULL)::int AS xga_present,
        COUNT(*) FILTER (WHERE ms.shots IS NOT NULL)::int AS shots_present,
        COUNT(*) FILTER (WHERE ms."shotsOnTarget" IS NOT NULL)::int AS shots_on_target_present,
        COUNT(*) FILTER (WHERE ms.corners IS NOT NULL)::int AS corners_present
      FROM "MatchStatistics" ms
      JOIN "DataSource" ds ON ds.id = ms."dataSourceId"
      WHERE ds.identifier = 'footystats'
      GROUP BY ms."matchId"
    ),
    odds AS (
      SELECT
        o."matchId" AS match_id,
        COUNT(*)::int AS odds_rows,
        COUNT(*) FILTER (WHERE o."timingKnown")::int AS verified_rows
      FROM "OddsSnapshot" o
      JOIN "DataSource" ds ON ds.id = o."dataSourceId"
      WHERE ds.identifier = 'footystats'
      GROUP BY o."matchId"
    ),
    players AS (
      SELECT pms."matchId" AS match_id, COUNT(*)::int AS player_rows
      FROM "PlayerMatchStatistics" pms
      GROUP BY pms."matchId"
    )
    SELECT
      c.name AS "competitionName",
      c.country AS country,
      s.name AS "seasonName",
      COUNT(m.id)::int AS "importedMatches",
      COUNT(m.id) FILTER (WHERE m.status = 'FINISHED')::int AS "finishedMatches",
      COUNT(m.id) FILTER (WHERE m."kickoffPrecision" = 'INSTANT')::int AS "reliableKickoffMatches",
      COUNT(m.id) FILTER (
        WHERE m.status = 'FINISHED' AND m."homeGoals" IS NOT NULL AND m."awayGoals" IS NOT NULL
      )::int AS "completeResultMatches",
      COUNT(m.id) FILTER (WHERE COALESCE(ms.xg_present, 0) >= 2)::int AS "matchesWithXg",
      COUNT(m.id) FILTER (WHERE COALESCE(ms.xga_present, 0) >= 2)::int AS "matchesWithXga",
      COUNT(m.id) FILTER (WHERE COALESCE(ms.shots_present, 0) >= 2)::int AS "matchesWithShots",
      COUNT(m.id) FILTER (WHERE COALESCE(ms.shots_on_target_present, 0) >= 2)::int AS "matchesWithShotsOnTarget",
      COUNT(m.id) FILTER (WHERE COALESCE(ms.corners_present, 0) >= 2)::int AS "matchesWithCorners",
      COUNT(m.id) FILTER (WHERE COALESCE(ms.xg_zero, 0) > 0)::int AS "matchesWithExplicitZeroXg",
      COUNT(m.id) FILTER (WHERE COALESCE(players.player_rows, 0) > 0)::int AS "matchesWithPlayerStatistics",
      COUNT(m.id) FILTER (WHERE COALESCE(odds.odds_rows, 0) > 0)::int AS "matchesWithOdds",
      COALESCE(SUM(odds.odds_rows), 0)::int AS "oddsRecords",
      COALESCE(SUM(odds.verified_rows), 0)::int AS "verifiedOddsCaptureRecords"
    FROM "Season" s
    JOIN "Competition" c ON c.id = s."competitionId"
    LEFT JOIN "Match" m ON m."seasonId" = s.id
    LEFT JOIN match_stats ms ON ms.match_id = m.id
    LEFT JOIN odds ON odds.match_id = m.id
    LEFT JOIN players ON players.match_id = m.id
    WHERE EXISTS (
      SELECT 1
      FROM "ProviderEntityMapping" pem
      JOIN "DataSource" ds ON ds.id = pem."dataSourceId"
      WHERE ds.identifier = 'footystats' AND pem."seasonId" = s.id
    )
    GROUP BY c.name, c.country, s.name
    ORDER BY c.name, s.name
  `);

  const checkpoints = await prisma.historicalImportCheckpoint.findMany({
    where: { dataSource: { identifier: "footystats" } },
    orderBy: { updatedAt: "desc" },
  });
  const bySeason = new Map<string, { status: SeasonCoverage["checkpointStatus"]; expected: number | null }>();
  for (const checkpoint of checkpoints) {
    const key = `${checkpoint.competitionName}::${checkpoint.competitionCountry}::${checkpoint.seasonName}`;
    const current = bySeason.get(key);
    if (!current) {
      bySeason.set(key, { status: checkpoint.status, expected: checkpoint.providerTotalResults });
    } else if (current.expected === null && checkpoint.providerTotalResults !== null) {
      current.expected = checkpoint.providerTotalResults;
    }
  }

  const seasons = rows.map((row) => {
    const checkpoint = bySeason.get(`${row.competitionName}::${row.country}::${row.seasonName}`);
    return classifySeasonCoverage({
      competitionName: row.competitionName,
      country: row.country,
      seasonName: row.seasonName,
      importedMatches: numberFrom(row.importedMatches),
      expectedMatches: checkpoint?.expected ?? null,
      finishedMatches: numberFrom(row.finishedMatches),
      reliableKickoffMatches: numberFrom(row.reliableKickoffMatches),
      completeResultMatches: numberFrom(row.completeResultMatches),
      matchesWithXg: numberFrom(row.matchesWithXg),
      matchesWithXga: numberFrom(row.matchesWithXga),
      matchesWithShots: numberFrom(row.matchesWithShots),
      matchesWithShotsOnTarget: numberFrom(row.matchesWithShotsOnTarget),
      matchesWithCorners: numberFrom(row.matchesWithCorners),
      matchesWithExplicitZeroXg: numberFrom(row.matchesWithExplicitZeroXg),
      matchesWithPlayerStatistics: numberFrom(row.matchesWithPlayerStatistics),
      matchesWithOdds: numberFrom(row.matchesWithOdds),
      oddsRecords: numberFrom(row.oddsRecords),
      verifiedOddsCaptureRecords: numberFrom(row.verifiedOddsCaptureRecords),
      checkpointStatus: checkpoint?.status ?? null,
    });
  });

  const known = new Set(seasons.map((season) => `${season.competitionName}::${season.country}::${season.seasonName}`));
  for (const competition of input.manifest?.competitions ?? []) {
    if (competition.availability !== "MATCHED" || !competition.country) {
      continue;
    }
    for (const season of competition.seasons) {
      if (season.availability !== "AVAILABLE") {
        continue;
      }
      const key = `${competition.name}::${competition.country}::${season.name}`;
      if (known.has(key)) {
        continue;
      }
      seasons.push(
        classifySeasonCoverage({
          competitionName: competition.name,
          country: competition.country,
          seasonName: season.name,
          importedMatches: 0,
          expectedMatches: null,
          finishedMatches: 0,
          reliableKickoffMatches: 0,
          completeResultMatches: 0,
          matchesWithXg: 0,
          matchesWithXga: 0,
          matchesWithShots: 0,
          matchesWithShotsOnTarget: 0,
          matchesWithCorners: 0,
          matchesWithExplicitZeroXg: 0,
          matchesWithPlayerStatistics: 0,
          matchesWithOdds: 0,
          oddsRecords: 0,
          verifiedOddsCaptureRecords: 0,
          checkpointStatus: null,
        }),
      );
    }
  }
  seasons.sort((left, right) =>
    `${left.competitionName}:${left.seasonName}`.localeCompare(`${right.competitionName}:${right.seasonName}`),
  );

  return {
    provider: "footystats",
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    statusMeaning: COVERAGE_STATUS_MEANING,
    seasons,
  };
}

interface RawCoverageRow {
  competitionName: string;
  country: string;
  seasonName: string;
  importedMatches: number | bigint;
  finishedMatches: number | bigint;
  reliableKickoffMatches: number | bigint;
  completeResultMatches: number | bigint;
  matchesWithXg: number | bigint;
  matchesWithXga: number | bigint;
  matchesWithShots: number | bigint;
  matchesWithShotsOnTarget: number | bigint;
  matchesWithCorners: number | bigint;
  matchesWithExplicitZeroXg: number | bigint;
  matchesWithPlayerStatistics: number | bigint;
  matchesWithOdds: number | bigint;
  oddsRecords: number | bigint;
  verifiedOddsCaptureRecords: number | bigint;
}

function percent(numerator: number, denominator: number | null): number | null {
  if (denominator === null || denominator === 0) {
    return null;
  }
  return Math.round((numerator / denominator) * 1000) / 10;
}

function formatPercent(value: number | null): string {
  return value === null ? "n/a" : `${value.toFixed(1)}%`;
}

function numberFrom(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}
