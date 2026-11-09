import { readFile } from "node:fs/promises";
import { estimatePlayerRequests, RECOMMENDED_FIRST_IMPORT, type PlayerRequestBudget } from "./budget.js";
import type { PlayerIngestionConfig } from "./config.js";
import { HISTORICAL_SEASON_END, HISTORICAL_SEASON_START, TARGET_LEAGUES } from "./fields.js";
import { seasonNamesInRange } from "../historical/config.js";

export interface ManifestSeason {
  name: string;
  providerSeasonId: string | null;
  availability?: string;
}

export interface ManifestCompetition {
  name: string;
  country: string | null;
  competitionExternalId: string | null;
  seasons: ManifestSeason[];
}

export interface PlannedPlayerSeason {
  competitionName: string;
  country: string;
  competitionExternalId: string | null;
  seasonName: string;
  providerSeasonId: string | null;
  internalSeasonId: string | null;
  currentSeason: boolean;
  selected: boolean;
  estimatedMinimumRequests: number;
  estimatedMaximumRequests: number | null;
  limitation: string | null;
  completedImport: { pagesCompleted: number; pagesExpected: number } | null;
}

export interface PlayerImportPlan {
  provider: "footystats";
  dryRun: true;
  providerRequests: 0;
  enabled: boolean;
  selected: PlannedPlayerSeason[];
  notSelected: Array<{ competitionName: string; seasonName: string; reason: string }>;
  missingProviderSeasonIds: PlannedPlayerSeason[];
  budget: PlayerRequestBudget;
  recommendedFirstImport: typeof RECOMMENDED_FIRST_IMPORT;
  catalogCombinations: number;
  limitations: string[];
}

export async function readManifestFile(filePath: string): Promise<ManifestCompetition[] | null> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as { competitions?: ManifestCompetition[] };
    return Array.isArray(parsed.competitions) ? parsed.competitions : null;
  } catch {
    return null;
  }
}

export function selectPlayerCompetitions<T>(competitions: readonly T[], maxCompetitions: number): T[] {
  return competitions.slice(0, maxCompetitions);
}

export function selectPlayerSeasons(seasons: readonly string[], maxSeasons: number, currentSeason: string): string[] {
  if (seasons.length <= maxSeasons) {
    return [...seasons];
  }
  const earlier = seasons.filter((season) => season !== currentSeason);
  const preferred = seasons.includes(currentSeason) ? [currentSeason, ...earlier] : [...seasons];
  return preferred.slice(0, maxSeasons);
}

export function buildPlayerPlan(input: {
  config: PlayerIngestionConfig;
  leagueManifest: ManifestCompetition[] | null;
  currentManifest: ManifestCompetition[] | null;
  internalSeasonIds?: Map<string, string | null>;
  completedImports?: Map<string, { pagesCompleted: number; pagesExpected: number }>;
}): PlayerImportPlan {
  const historical = seasonNamesInRange(HISTORICAL_SEASON_START, HISTORICAL_SEASON_END);
  const selectedCompetitions = selectPlayerCompetitions(input.config.competitions, input.config.maxCompetitions);
  const selectedSeasons = selectPlayerSeasons(input.config.seasons, input.config.maxSeasons, input.config.currentSeason);
  const selected: PlannedPlayerSeason[] = [];
  const notSelected: PlayerImportPlan["notSelected"] = [];
  for (const competition of selectedCompetitions) {
    for (const seasonName of selectedSeasons) {
      const source = seasonName === input.config.currentSeason ? input.currentManifest : input.leagueManifest;
      const found = findSeason(source, competition.name, competition.country, seasonName);
      const key = `${competition.country}::${competition.name}::${seasonName}`;
      const row: PlannedPlayerSeason = {
        competitionName: competition.name,
        country: competition.country,
        competitionExternalId: found?.competitionExternalId ?? null,
        seasonName,
        providerSeasonId: found?.providerSeasonId ?? null,
        internalSeasonId: input.internalSeasonIds?.get(key) ?? null,
        currentSeason: seasonName === input.config.currentSeason,
        selected: true,
        estimatedMinimumRequests: found?.providerSeasonId ? 1 : 0,
        estimatedMaximumRequests: found?.providerSeasonId ? input.config.maxPages : 0,
        limitation: seasonLimitation(found, input.leagueManifest, input.currentManifest, input.internalSeasonIds, `${competition.country}::${competition.name}::${seasonName}`),
        completedImport: input.completedImports?.get(key) ?? null,
      };
      selected.push(row);
    }
  }
  for (const competition of TARGET_LEAGUES) {
    for (const seasonName of [...historical, input.config.currentSeason]) {
      const chosen = selected.some((row) => row.competitionName === competition.name && row.seasonName === seasonName);
      if (!chosen) {
        notSelected.push({
          competitionName: competition.name,
          seasonName,
          reason: "Not selected. The default plan does not import every league or historical season.",
        });
      }
    }
  }
  const catalogCombinations = input.config.competitions.length * input.config.seasons.length;
  const selectable = selected.filter((row) => row.providerSeasonId && !row.limitation);
  const budget = estimatePlayerRequests({
    selectedSeasons: selectable.length,
    currentSeasons: selectable.filter((row) => row.currentSeason).length,
    historicalSeasons: 5 * 10,
    includeIndividualPlayers: input.config.includeIndividualPlayers,
    includeMatchDetails: input.config.includeMatchDetails,
    historicalSnapshots: false,
    snapshotsPerSeason: input.config.snapshotsPerSeason,
    maxPages: input.config.maxPages,
    knownPlayerCount: null,
    knownMatchCount: null,
  });
  return {
    provider: "footystats",
    dryRun: true,
    providerRequests: 0,
    enabled: input.config.enabled,
    selected,
    notSelected,
    missingProviderSeasonIds: selected.filter((row) => !row.providerSeasonId),
    budget,
    recommendedFirstImport: RECOMMENDED_FIRST_IMPORT,
    catalogCombinations,
    limitations: [
      "Player counts are unknown, so page counts above the first request are unknown.",
      "max_time historical snapshots are not requested. Their semantics are UNVERIFIED.",
      "Individual player-stats and match-detail requests stay at zero unless the config enables them.",
      "A season without a stored provider season id is not requested.",
      "No FootyStats request is made by the plan command.",
      catalogCombinations > selected.length
        ? `The configuration lists ${catalogCombinations} league-season combinations. This plan authorizes ${selected.length} because maxCompetitions is ${input.config.maxCompetitions} and maxSeasons is ${input.config.maxSeasons}. Importing every combination requires those limits to be raised explicitly.`
        : `This plan authorizes all ${catalogCombinations} configured league-season combinations.`,
      `maxRequests is ${input.config.maxRequests} and maxPages is ${input.config.maxPages}. Another league can need more pages than this cap. A season that stops before pager.max_page stays PARTIAL. A season that is not started after maxRequests stays BLOCKED.`,
      "A completedImport value means stored pagination for that league-season is already complete. Those pages stay stored while refreshCompleted is false.",
    ],
  };
}

export function buildCoverageMatrix(input: {
  leagueManifest: ManifestCompetition[] | null;
  currentManifest: ManifestCompetition[] | null;
  currentSeason: string;
}): Array<Record<string, string>> {
  const seasons = [...seasonNamesInRange(HISTORICAL_SEASON_START, HISTORICAL_SEASON_END), input.currentSeason];
  const rows: Array<Record<string, string>> = [];
  for (const competition of TARGET_LEAGUES) {
    for (const seasonName of seasons) {
      const source = seasonName === input.currentSeason ? input.currentManifest : input.leagueManifest;
      const found = findSeason(source, competition.name, competition.country, seasonName);
      const seasonStatus = !source ? "NOT_CHECKED" : found?.providerSeasonId ? "AVAILABLE" : "UNAVAILABLE";
      rows.push({
        league: competition.name,
        country: competition.country,
        season: seasonName,
        providerSeasonId: found?.providerSeasonId ?? "",
        seasonIdentifier: seasonStatus,
        playerStatistics: "NOT_CHECKED",
        matchLineups: "NOT_CHECKED",
        matchParticipation: "NOT_CHECKED",
        injuriesAndSuspensions: "UNAVAILABLE",
        evidence:
          seasonStatus === "AVAILABLE"
            ? "Season id comes from a stored league-list manifest. Player payloads were not fetched."
            : "No stored season id was available offline, or the manifest was missing.",
      });
    }
  }
  return rows;
}

function findSeason(
  manifest: ManifestCompetition[] | null,
  name: string,
  country: string,
  seasonName: string,
): { providerSeasonId: string | null; competitionExternalId: string | null } | null {
  if (!manifest) {
    return null;
  }
  const competition = manifest.find((item) => item.name === name && item.country === country);
  const season = competition?.seasons.find((item) => item.name === seasonName);
  if (!competition || !season) {
    return null;
  }
  return { providerSeasonId: season.providerSeasonId, competitionExternalId: competition.competitionExternalId };
}

function seasonLimitation(
  found: { providerSeasonId: string | null } | null,
  leagueManifest: ManifestCompetition[] | null,
  currentManifest: ManifestCompetition[] | null,
  internalSeasonIds: Map<string, string | null> | undefined,
  key: string,
): string | null {
  const base = limitationFor(found, leagueManifest, currentManifest);
  if (base || !internalSeasonIds || !found?.providerSeasonId) {
    return base;
  }
  if (!internalSeasonIds.get(key)) {
    return "The internal season is not stored. Import fixtures before player statistics. No player request is sent.";
  }
  return null;
}

function limitationFor(
  found: { providerSeasonId: string | null } | null,
  leagueManifest: ManifestCompetition[] | null,
  currentManifest: ManifestCompetition[] | null,
): string | null {
  if (!leagueManifest && !currentManifest) {
    return "Season discovery manifest is missing. Provider season ids were not checked.";
  }
  if (!found) {
    return "The stored manifest has no row for this competition and season.";
  }
  if (!found.providerSeasonId) {
    return "The stored manifest has no provider season id.";
  }
  return null;
}
