import type { CompetitionCategory, CompetitionType } from "@football-analytics/shared";
import type { HistoricalImportConfig } from "./config.js";
import { competitionExternalId, seasonInRange, seasonNamesInRange } from "./config.js";

export type SeasonAvailability = "AVAILABLE" | "UNAVAILABLE" | "OUT_OF_RANGE";

export interface DiscoveredSeason {
  name: string;
  providerSeasonId: string | null;
  providerYear: number | string | null;
  availability: SeasonAvailability;
  reason: string | null;
}

export interface DiscoveredCompetition {
  name: string;
  country: string | null;
  providerName: string | null;
  providerLeagueName: string | null;
  providerCompetitionId: null;
  competitionExternalId: string | null;
  availability: "MATCHED" | "AMBIGUOUS" | "NOT_FOUND";
  candidates: Array<{ providerName: string; country: string; leagueName: string }>;
  seasons: DiscoveredSeason[];
  internalName?: string | null;
  category?: CompetitionCategory | null;
  providerType?: CompetitionType;
  entitlement?: "UNKNOWN" | "SELECTED" | "NOT_SELECTED";
  limitations?: string[];
  selectedForImport?: boolean;
}

export interface SeasonDiscoveryManifest {
  provider: "footystats";
  retrievedAt: string;
  source: {
    endpoint: "/league-list";
    competitionIdField: null;
    seasonIdField: "season.id";
    seasonYearField: "season.year";
    note: string;
  };
  competitions: DiscoveredCompetition[];
}

export interface ProviderLeague {
  name: string;
  leagueName: string;
  country: string;
  seasons: Array<{ id: string; year: number | string }>;
  source: Record<string, unknown>;
}

/**
 * The documented league-list fields are name, league_name, country, season.id, and season.year.
 * Eight-digit years such as 20182019 become 2018/2019. Four-digit years stay calendar seasons.
 * Anything else is kept as unavailable instead of being rewritten into a season name.
 */
export function formatProviderSeasonYear(year: number): { name: string } | { error: string } {
  if (!Number.isInteger(year)) {
    return { error: "season year is not an integer" };
  }
  if (year >= 10_000_000 && year <= 99_999_999) {
    const start = Math.floor(year / 10_000);
    const end = year % 10_000;
    if (end !== start + 1) {
      return { error: `season year ${year} is not a consecutive pair` };
    }
    if (start < 1900 || end > 2100) {
      return { error: "season year is outside 1900-2100" };
    }
    return { name: `${start}/${end}` };
  }
  if (year >= 1900 && year <= 2100) {
    return { name: String(year) };
  }
  return { error: `season year ${year} is not a documented 4-digit or 8-digit value` };
}

export function buildDiscoveryManifest(input: {
  leagues: unknown[];
  config: HistoricalImportConfig;
  retrievedAt: string;
}): SeasonDiscoveryManifest {
  const leagues = input.leagues.map(readLeague);
  return {
    provider: "footystats",
    retrievedAt: input.retrievedAt,
    source: {
      endpoint: "/league-list",
      competitionIdField: null,
      seasonIdField: "season.id",
      seasonYearField: "season.year",
      note: "league-list does not provide a competition id. Season ids are copied from season.id and are not calculated.",
    },
    competitions: input.config.competitions.map((selector) => matchCompetition(selector, leagues, input.config)),
  };
}

export function assertManifestUsable(manifest: SeasonDiscoveryManifest): void {
  const ambiguous = manifest.competitions.filter((competition) => competition.availability === "AMBIGUOUS");
  if (ambiguous.length > 0) {
    const names = ambiguous.map((competition) => competition.name).join(", ");
    throw new Error(
      `Historical import competitions are ambiguous without a country: ${names}. Set country to the provider country.`,
    );
  }
}

function matchCompetition(
  selector: { name: string; country: string | null },
  leagues: Array<ProviderLeague | { error: string }>,
  config: HistoricalImportConfig,
): DiscoveredCompetition {
  const readable = leagues.filter((league): league is ProviderLeague => !("error" in league));
  const matches = readable.filter((league) => leagueMatches(league, selector));
  if (matches.length === 0) {
    return {
      name: selector.name,
      country: selector.country,
      providerName: null,
      providerLeagueName: null,
      providerCompetitionId: null,
      competitionExternalId: null,
      availability: "NOT_FOUND",
      candidates: [],
      seasons: seasonNamesInRange(config.startSeason, config.endSeason).map((name) => ({
        name,
        providerSeasonId: null,
        providerYear: null,
        availability: "UNAVAILABLE",
        reason: "The provider league-list response did not include this competition.",
      })),
    };
  }
  if (matches.length > 1) {
    return {
      name: selector.name,
      country: selector.country,
      providerName: null,
      providerLeagueName: null,
      providerCompetitionId: null,
      competitionExternalId: null,
      availability: "AMBIGUOUS",
      candidates: matches.map((league) => ({
        providerName: league.name,
        country: league.country,
        leagueName: league.leagueName,
      })),
      seasons: [],
    };
  }
  const league = matches[0]!;
  const seasons = league.seasons.map((season) => toDiscoveredSeason(season, config));
  const present = new Set(seasons.map((season) => season.name));
  for (const name of seasonNamesInRange(config.startSeason, config.endSeason)) {
    if (!present.has(name)) {
      seasons.push({
        name,
        providerSeasonId: null,
        providerYear: null,
        availability: "UNAVAILABLE",
        reason: "The provider response did not include this season id.",
      });
    }
  }
  seasons.sort((left, right) => left.name.localeCompare(right.name));
  return {
    name: league.leagueName,
    country: league.country,
    providerName: league.name,
    providerLeagueName: league.leagueName,
    providerCompetitionId: null,
    competitionExternalId: competitionExternalId(league.country, league.leagueName),
    availability: "MATCHED",
    candidates: [],
    seasons,
  };
}

function toDiscoveredSeason(
  season: { id: string; year: number | string },
  config: HistoricalImportConfig,
): DiscoveredSeason {
  const yearNumber = typeof season.year === "number" ? season.year : Number(season.year);
  if (!Number.isInteger(yearNumber)) {
    return {
      name: String(season.year),
      providerSeasonId: null,
      providerYear: season.year,
      availability: "UNAVAILABLE",
      reason: "The provider year could not be read as an integer, so no season id was kept.",
    };
  }
  const formatted = formatProviderSeasonYear(yearNumber);
  if ("error" in formatted) {
    return {
      name: String(season.year),
      providerSeasonId: null,
      providerYear: yearNumber,
      availability: "UNAVAILABLE",
      reason: formatted.error,
    };
  }
  const inRange = seasonInRange(formatted.name, config.startSeason, config.endSeason);
  return {
    name: formatted.name,
    providerSeasonId: season.id,
    providerYear: yearNumber,
    availability: inRange ? "AVAILABLE" : "OUT_OF_RANGE",
    reason: inRange ? null : "The season is outside the configured year range.",
  };
}

function leagueMatches(league: ProviderLeague, selector: { name: string; country: string | null }): boolean {
  const nameMatches = league.leagueName === selector.name || league.name === selector.name;
  if (!nameMatches) {
    return false;
  }
  if (selector.country && league.country !== selector.country) {
    return false;
  }
  return true;
}

export function parseProviderLeagues(leagues: unknown[]): Array<ProviderLeague | { error: string }> {
  return leagues.map(readLeague);
}

export function readEntitlement(record: Record<string, unknown>): "UNKNOWN" | "SELECTED" | "NOT_SELECTED" {
  const keys = ["selected", "subscribed", "subscription", "entitled", "access"];
  for (const key of keys) {
    if (!(key in record)) {
      continue;
    }
    const value = record[key];
    if (value === true || value === "true" || value === "yes" || value === "selected") {
      return "SELECTED";
    }
    if (value === false || value === "false" || value === "no" || value === "unselected") {
      return "NOT_SELECTED";
    }
  }
  return "UNKNOWN";
}

function readLeague(value: unknown): ProviderLeague | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "league entry is not an object" };
  }
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.league_name !== "string" || typeof record.country !== "string") {
    return { error: "league entry is missing name, league_name, or country" };
  }
  if (!Array.isArray(record.season)) {
    return { error: "league entry is missing the season array" };
  }
  const seasons: Array<{ id: string; year: number | string }> = [];
  for (const season of record.season) {
    if (!season || typeof season !== "object" || Array.isArray(season)) {
      continue;
    }
    const item = season as Record<string, unknown>;
    if (item.id === undefined || item.id === null || item.year === undefined || item.year === null) {
      continue;
    }
    if (typeof item.year !== "number" && typeof item.year !== "string") {
      continue;
    }
    seasons.push({ id: String(item.id), year: item.year });
  }
  return {
    name: record.name,
    leagueName: record.league_name,
    country: record.country,
    seasons,
    source: record,
  };
}
