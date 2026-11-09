import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@football-analytics/database";
import { estimatePlayerRequests } from "./budget.js";
import { PLAYER_FIELD_CATALOG, UNVERIFIED_PLAYER_FIELDS } from "./fields.js";
import { MAX_TIME_VALIDATION_CASES } from "./max-time.js";
import { buildCoverageMatrix, type ManifestCompetition } from "./plan.js";
import { assessPlayerQuality, type QualityCheck } from "./quality.js";

export async function buildPlayerHealth(prisma: PrismaClient): Promise<Record<string, unknown>> {
  const [
    players,
    mappings,
    unresolvedMemberships,
    ambiguousReviews,
    memberships,
    seasonStatistics,
    snapshots,
    observations,
    appearances,
    checkpoints,
  ] = await Promise.all([
    prisma.player.count(),
    prisma.providerEntityMapping.count({ where: { entityType: "PLAYER" } }),
    prisma.playerTeamMembership.count({ where: { resolutionStatus: "UNRESOLVED" } }),
    prisma.playerIdentityReview.count({ where: { status: "AMBIGUOUS" } }),
    prisma.playerTeamMembership.count(),
    prisma.playerSeasonStatistics.count(),
    prisma.playerStatisticsSnapshot.groupBy({ by: ["provenance"], _count: { _all: true } }),
    prisma.playerDataObservation.count(),
    prisma.playerMatchStatistics.count({ where: { lineupRole: { not: null } } }),
    prisma.historicalImportCheckpoint.findMany({
      where: { category: { in: ["PLAYER_STATISTICS", "MATCH_LINEUPS"] } },
      select: { competitionName: true, seasonName: true, category: true, status: true, pagesCompleted: true, pagesExpected: true, updatedAt: true },
    }),
  ]);
  const latestObservation = await prisma.playerDataObservation.findFirst({ orderBy: { firstObservedAt: "desc" } });
  return {
    provider: "footystats",
    providerRequests: 0,
    players,
    mappedPlayers: mappings,
    unresolvedMemberships,
    ambiguousNameCandidates: ambiguousReviews,
    memberships,
    seasonStatistics,
    snapshotsByProvenance: Object.fromEntries(snapshots.map((row) => [row.provenance, row._count._all])),
    observations,
    lineupAppearances: appearances,
    latestFirstObservedAt: latestObservation?.firstObservedAt.toISOString() ?? null,
    checkpoints,
    imported: players > 0 || observations > 0,
    inspection: {
      storedPlayers: players,
      clubsWithMappedMemberships: await prisma.playerTeamMembership.count({ where: { resolutionStatus: "MAPPED" } }),
      seasonsWithStatistics: await prisma.playerSeasonStatistics.findMany({ distinct: ["seasonId"], select: { seasonId: true } }).then((rows) => rows.length),
      unresolvedIdentities: await prisma.playerIdentityReview.count({ where: { status: { in: ["UNRESOLVED", "AMBIGUOUS"] } } }),
      safeHistoricalSnapshots: await prisma.playerStatisticsSnapshot.count({ where: { provenance: "VERIFIED_HISTORICAL_SNAPSHOT" } }),
    },
  };
}

export async function buildPlayerCoverage(input: {
  prisma: PrismaClient | null;
  leagueManifest: ManifestCompetition[] | null;
  currentManifest: ManifestCompetition[] | null;
  currentSeason: string;
  generatedAt: string;
}): Promise<Record<string, unknown>> {
  const health = input.prisma ? await buildPlayerHealth(input.prisma) : { imported: false, providerRequests: 0, database: "unavailable" };
  const imported = health.imported === true;
  const matrix = buildCoverageMatrix({
    leagueManifest: input.leagueManifest,
    currentManifest: input.currentManifest,
    currentSeason: input.currentSeason,
  });
  const estimates = estimatePlayerRequests({
    selectedSeasons: 1,
    currentSeasons: 5,
    historicalSeasons: 50,
    includeIndividualPlayers: false,
    includeMatchDetails: false,
    historicalSnapshots: false,
    snapshotsPerSeason: 1,
    maxPages: 1,
    knownPlayerCount: null,
    knownMatchCount: null,
  });
  const historicalEstimate = estimatePlayerRequests({
    selectedSeasons: 50,
    currentSeasons: 0,
    historicalSeasons: 50,
    includeIndividualPlayers: false,
    includeMatchDetails: false,
    historicalSnapshots: true,
    snapshotsPerSeason: 1,
    maxPages: 1,
    knownPlayerCount: null,
    knownMatchCount: null,
  });
  const quality = qualityForImport(imported);
  return {
    generatedAt: input.generatedAt,
    provider: "footystats",
    providerRequests: 0,
    footystatsCalled: false,
    imported,
    competitions: ["Premier League", "La Liga", "Serie A", "Bundesliga", "Ligue 1"],
    seasons: matrix,
    health,
    fieldCatalog: PLAYER_FIELD_CATALOG,
    unverifiedFields: UNVERIFIED_PLAYER_FIELDS,
    pointInTimeConfidence: imported ? "UNKNOWN_PROVENANCE_OR_CURRENT_OBSERVATION" : "NOT_IMPORTED",
    availabilityStatus: "UNAVAILABLE",
    availabilityNote: "No FootyStats injury or suspension feed was identified. Absence from a feed is not stored as fitness.",
    missingData: [
      "No player payload has been imported by this phase unless health.imported is true.",
      "Match lineup response shape and endpoint path are UNVERIFIED.",
      "max_time semantics are UNVERIFIED.",
      "Expected goals total, interceptions, save percentage, shots, and goals prevented are not mapped into normalized columns.",
    ],
    importReadiness: {
      readyForAuthorizedSinglePage: true,
      readyForHistoricalPointInTimeFeatures: false,
      reason: "Storage, identity, and dry-run planning are implemented. Historical feature use waits on a verified publication time or a verified max_time experiment.",
    },
    estimates: {
      defaultDisabledPlan: estimates,
      hypotheticalHistoricalSeasonsAtOnePage: historicalEstimate.historicalSnapshotRequests,
      note: "Maximum page counts stay null or capped because the player total is unknown. These numbers are not coverage percentages.",
    },
    maxTimeValidation: MAX_TIME_VALIDATION_CASES,
    quality,
  };
}

export function renderPlayerCoverageMarkdown(report: Record<string, unknown>): string {
  const health = report.health as { imported?: boolean; players?: number; mappedPlayers?: number; unresolvedMemberships?: number };
  const lines = [
    "# Player data coverage",
    "",
    `Generated: ${String(report.generatedAt)}`,
    `Provider: ${String(report.provider)}`,
    `Provider requests: ${String(report.providerRequests)}. FootyStats called: ${String(report.footystatsCalled)}.`,
    `Imported: ${String(report.imported)}.`,
    "",
    "Season ids below come from stored league-list manifests. Player statistics, lineups, and match participation were not fetched, so those cells stay `NOT_CHECKED`. Injury data is `UNAVAILABLE` because no provider endpoint was identified.",
    "",
    "| League | Season | Season id | Player statistics | Lineups | Participation | Injuries |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  const seasons = Array.isArray(report.seasons) ? report.seasons : [];
  for (const row of seasons) {
    if (!row || typeof row !== "object") {
      continue;
    }
    const item = row as Record<string, string>;
    lines.push(
      `| ${item.league} | ${item.season} | ${item.seasonIdentifier} | ${item.playerStatistics} | ${item.matchLineups} | ${item.matchParticipation} | ${item.injuriesAndSuspensions} |`,
    );
  }
  lines.push(
    "",
    `Stored players: ${health.players ?? 0}. Mapped provider ids: ${health.mappedPlayers ?? 0}. Unresolved memberships: ${health.unresolvedMemberships ?? 0}.`,
    "",
    "Normalized columns are limited to fields whose reviewed description refers to the player. Ambiguous or absent fields stay null.",
    "",
  );
  return lines.join("\n");
}

export async function writePlayerCoverage(report: Record<string, unknown>, directory: string): Promise<{ jsonPath: string; markdownPath: string }> {
  await mkdir(directory, { recursive: true });
  const jsonPath = path.join(directory, "player_coverage.json");
  const markdownPath = path.join(directory, "player_coverage.md");
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(markdownPath, renderPlayerCoverageMarkdown(report), "utf8");
  const qualityPath = path.join(directory, "player_quality.json");
  await writeFile(qualityPath, `${JSON.stringify({ generatedAt: report.generatedAt, checks: report.quality, providerRequests: 0 }, null, 2)}\n`, "utf8");
  return { jsonPath, markdownPath };
}

function qualityForImport(imported: boolean): QualityCheck[] {
  const checks = assessPlayerQuality({ players: [], snapshots: [], tested: { pagination: false, schema: false, leakage: false } });
  if (imported) {
    return checks;
  }
  return checks.map((check) => ({ ...check, status: "NOT_TESTED", count: 0, examples: [] }));
}
