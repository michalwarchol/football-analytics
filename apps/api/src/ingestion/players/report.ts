import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@football-analytics/database";
import { estimatePlayerRequests } from "./budget.js";
import { applyStoredPlayerCoverage, collectPlayerHealth, emptyPlayerHealth, type PlayerHealthReport } from "./diagnostics.js";
import { PLAYER_FIELD_CATALOG, UNVERIFIED_PLAYER_FIELDS } from "./fields.js";
import { MAX_TIME_VALIDATION_CASES } from "./max-time.js";
import { buildCoverageMatrix, type ManifestCompetition } from "./plan.js";
import { assessPlayerQuality, type QualityCheck } from "./quality.js";

export async function buildPlayerHealth(prisma: PrismaClient): Promise<PlayerHealthReport> {
  return collectPlayerHealth(prisma);
}

export async function buildPlayerCoverage(input: {
  prisma: PrismaClient | null;
  leagueManifest: ManifestCompetition[] | null;
  currentManifest: ManifestCompetition[] | null;
  currentSeason: string;
  generatedAt: string;
}): Promise<Record<string, unknown>> {
  const health = input.prisma ? await buildPlayerHealth(input.prisma) : emptyPlayerHealth();
  const imported = health.imported === true;
  const matrix = applyStoredPlayerCoverage(
    buildCoverageMatrix({
      leagueManifest: input.leagueManifest,
      currentManifest: input.currentManifest,
      currentSeason: input.currentSeason,
    }),
    health,
  );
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
    pointInTimeConfidence: pointInTimeConfidence(health),
    effectivePlayerImports: health.checkpoints.effective.filter((checkpoint) => checkpoint.category === "PLAYER_STATISTICS"),
    availabilityStatus: "UNAVAILABLE",
    availabilityNote: "No FootyStats injury or suspension feed was identified. Absence from a feed is not stored as fitness.",
    missingData: [
      imported
        ? "Player rows are stored. health.statisticsFields measures each column. A completed page count does not mean include=stats fields were returned."
        : "No player payload has been imported.",
      "Match lineup response shape and endpoint path are UNVERIFIED.",
      "max_time semantics are UNVERIFIED.",
      "Expected goals total, interceptions, save percentage, shots, and goals prevented are not mapped into normalized columns.",
    ],
    importReadiness: {
      readyForAuthorizedSinglePage: true,
      readyForHistoricalPointInTimeFeatures: false,
      reason: imported
        ? "Stored CURRENT_OBSERVATION snapshots are not verified historical features. Historical use still waits on a publication time that is strictly before the cutoff."
        : "Storage, identity, and dry-run planning are implemented. Historical feature use waits on a verified publication time or a verified max_time experiment.",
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
  const health = report.health as {
    players?: number;
    mappedPlayers?: number;
    unresolvedMemberships?: number;
    memberships?: number;
    inspection?: { clubsWithMappedMemberships?: number; playersWithMultipleClubMemberships?: number };
    statisticsFields?: { overall?: { summary?: string } };
    checkpoints?: { effective?: Array<Record<string, unknown>>; previousAttempts?: unknown[] };
  };
  const lines = [
    "# Player data coverage",
    "",
    `Generated: ${String(report.generatedAt)}`,
    `Provider: ${String(report.provider)}`,
    `Provider requests: ${String(report.providerRequests)}. FootyStats called: ${String(report.footystatsCalled)}.`,
    `Imported: ${String(report.imported)}.`,
    `Point-in-time confidence: ${String(report.pointInTimeConfidence)}.`,
    "",
    "Season ids come from stored league-list manifests. `playerStatistics` describes import pagination. `statisticalFieldCoverage` is measured from stored columns. A completed page count does not mean every field was returned. `NOT_CHECKED` means no stored import was found for that cell. Injuries stay `UNAVAILABLE` because no provider endpoint was identified. `CURRENT_OBSERVATION` is not verified historical data.",
    "",
    "| League | Season | Season id | Import attempted | Import completed | Player statistics | Field coverage | Lineups | Participation | Historical point-in-time | Injuries |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const seasons = Array.isArray(report.seasons) ? report.seasons : [];
  for (const row of seasons) {
    if (!row || typeof row !== "object") {
      continue;
    }
    const item = row as Record<string, string>;
    lines.push(
      `| ${item.league} | ${item.season} | ${item.seasonIdentifier} | ${item.playerImportAttempted} | ${item.playerImportCompleted} | ${item.playerStatistics} | ${item.statisticalFieldCoverage} | ${item.matchLineups} | ${item.matchParticipation} | ${item.historicalPointInTime} | ${item.injuriesAndSuspensions} |`,
    );
  }
  const effective = health.checkpoints?.effective ?? [];
  lines.push(
    "",
    `Stored players: ${health.players ?? 0}. Mapped provider ids: ${health.mappedPlayers ?? 0}. Membership records: ${health.memberships ?? 0}. Unique mapped clubs: ${health.inspection?.clubsWithMappedMemberships ?? 0}. Players with multiple memberships: ${health.inspection?.playersWithMultipleClubMemberships ?? 0}. Unresolved memberships: ${health.unresolvedMemberships ?? 0}.`,
    `Measured field coverage: ${health.statisticsFields?.overall?.summary ?? "NOT_CHECKED"}.`,
    "",
    "Effective player-import checkpoints:",
  );
  const playerImports = effective.filter((checkpoint) => checkpoint.category === "PLAYER_STATISTICS");
  if (playerImports.length === 0) {
    lines.push("", "None.");
  } else {
    for (const checkpoint of playerImports) {
      lines.push(
        "",
        `- ${String(checkpoint.competitionName)} ${String(checkpoint.seasonName)}: ${String(checkpoint.status)} ${String(checkpoint.pagesCompleted)}/${String(checkpoint.pagesExpected)} pages.`,
      );
    }
  }
  lines.push(
    "",
    `Previous checkpoint configurations: ${health.checkpoints?.previousAttempts?.length ?? 0}. They stay in the audit history and are not the effective status.`,
    "",
    "Normalized columns are limited to fields whose reviewed description refers to the player. A missing value stays null. Zero is a measured value.",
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

function pointInTimeConfidence(health: PlayerHealthReport): string {
  if (!health.imported) {
    return "NOT_IMPORTED";
  }
  if (health.historicalPointInTime.verifiedHistoricalSnapshots > 0) {
    return "VERIFIED_SNAPSHOTS_PRESENT_CUTOFF_NOT_EVALUATED_HERE";
  }
  if (health.historicalPointInTime.currentObservations > 0) {
    return "CURRENT_OBSERVATION_NOT_VERIFIED_HISTORICAL";
  }
  return "NOT_IMPORTED";
}

function qualityForImport(imported: boolean): QualityCheck[] {
  const checks = assessPlayerQuality({ players: [], snapshots: [], tested: { pagination: false, schema: false, leakage: false } });
  if (imported) {
    return checks;
  }
  return checks.map((check) => ({ ...check, status: "NOT_TESTED", count: 0, examples: [] }));
}
