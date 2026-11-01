import type { CompetitionCatalog, CompetitionCatalogEntry } from "./cup-config.js";
import { seasonInRange, seasonNamesInRange, competitionExternalId, seasonStartYear } from "./config.js";
import {
  formatProviderSeasonYear,
  parseProviderLeagues,
  readEntitlement,
  type DiscoveredCompetition,
  type DiscoveredSeason,
  type ProviderLeague,
  type SeasonDiscoveryManifest,
} from "./discovery.js";

export interface CupDiscoveryManifest extends SeasonDiscoveryManifest {
  catalogVersion: string;
  entitlementNote: string;
  notSelected: DiscoveredCompetition[];
}

export function buildCupDiscoveryManifest(input: {
  leagues: unknown[];
  catalog: CompetitionCatalog;
  startSeason: string;
  endSeason: string;
  selectedInternalNames: string[];
  retrievedAt: string;
}): CupDiscoveryManifest {
  const readable = parseProviderLeagues(input.leagues).filter((league): league is ProviderLeague => !("error" in league));
  const selected = new Set(input.selectedInternalNames);
  const competitions: DiscoveredCompetition[] = [];
  const notSelected: DiscoveredCompetition[] = [];
  for (const entry of input.catalog.entries) {
    const discovered = discoverEntry(entry, readable, input.startSeason, input.endSeason, selected.has(entry.internalName));
    if (entry.selectedForCupImport && selected.has(entry.internalName)) {
      competitions.push(discovered);
    } else {
      notSelected.push(discovered);
    }
  }
  return {
    provider: "footystats",
    retrievedAt: input.retrievedAt,
    catalogVersion: input.catalog.version,
    entitlementNote:
      "FootyStats league-list does not document a subscription field. Entitlement stays UNKNOWN unless the payload contains selected, subscribed, subscription, entitled, or access.",
    source: {
      endpoint: "/league-list",
      competitionIdField: null,
      seasonIdField: "season.id",
      seasonYearField: "season.year",
      note: "Season ids are copied from the provider. Missing seasons are not invented. Qualification rounds and super cups stay out of the import selection.",
    },
    competitions,
    notSelected,
  };
}

function discoverEntry(
  entry: CompetitionCatalogEntry,
  leagues: ProviderLeague[],
  startSeason: string,
  endSeason: string,
  selectedForImport: boolean,
): DiscoveredCompetition {
  const matches = leagues.filter((league) => aliasesMatch(league, entry));
  const limitations = [...entryLimitations(entry, selectedForImport)];
  if (matches.length === 0) {
    return {
      name: entry.internalName,
      internalName: entry.internalName,
      country: entry.country,
      providerName: null,
      providerLeagueName: null,
      providerCompetitionId: null,
      competitionExternalId: null,
      availability: "NOT_FOUND",
      candidates: [],
      seasons: seasonNamesInRange(startSeason, endSeason).map((name) => ({
        name,
        providerSeasonId: null,
        providerYear: null,
        availability: seasonStartYear(name) < seasonStartYear(entry.existsFromSeason) ? "UNAVAILABLE" : "UNAVAILABLE",
        reason:
          seasonStartYear(name) < seasonStartYear(entry.existsFromSeason)
            ? `${entry.internalName} did not exist in ${name}. No season id was invented.`
            : "The provider league-list response did not include this competition.",
      })),
      category: entry.category,
      providerType: entry.providerType,
      entitlement: "UNKNOWN",
      limitations,
      selectedForImport,
    };
  }
  if (matches.length > 1) {
    return {
      name: entry.internalName,
      internalName: entry.internalName,
      country: entry.country,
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
      category: entry.category,
      providerType: entry.providerType,
      entitlement: "UNKNOWN",
      limitations: [...limitations, "More than one provider competition matched the aliases. None was selected."],
      selectedForImport: false,
    };
  }
  const league = matches[0]!;
  const entitlement = readEntitlement(league.source);
  const seasons = providerSeasons(league, entry, startSeason, endSeason);
  return {
    name: league.leagueName,
    internalName: entry.internalName,
    country: league.country,
    providerName: league.name,
    providerLeagueName: league.leagueName,
    providerCompetitionId: null,
    competitionExternalId: competitionExternalId(league.country, league.leagueName),
    availability: "MATCHED",
    candidates: [],
    seasons,
    category: entry.category,
    providerType: entry.providerType,
    entitlement,
    limitations,
    selectedForImport,
  };
}

function aliasesMatch(league: ProviderLeague, entry: CompetitionCatalogEntry): boolean {
  const aliasHit = entry.nameAliases.some((alias) => alias === league.leagueName || alias === league.name);
  if (!aliasHit) {
    return false;
  }
  if (entry.country && league.country !== entry.country) {
    return false;
  }
  return true;
}

function entryLimitations(entry: CompetitionCatalogEntry, selectedForImport: boolean): string[] {
  const notes: string[] = [];
  if (!entry.historicalContext) {
    notes.push("Catalog marks this competition as outside historical context.");
  }
  if (!selectedForImport) {
    notes.push("Not selected for import. Discovery only.");
  }
  if (entry.category === "EUROPEAN_QUALIFICATION" || entry.category === "DOMESTIC_SUPER_CUP") {
    notes.push("Qualification rounds and domestic super cups are not imported unless the cup import config selects them.");
  }
  return notes;
}

function providerSeasons(league: ProviderLeague, entry: CompetitionCatalogEntry, startSeason: string, endSeason: string): DiscoveredSeason[] {
  const seasons = league.seasons.map((season) => toSeason(season, entry, startSeason, endSeason));
  const present = new Set(seasons.map((season) => season.name));
  for (const name of seasonNamesInRange(startSeason, endSeason)) {
    if (!present.has(name)) {
      seasons.push({
        name,
        providerSeasonId: null,
        providerYear: null,
        availability: "UNAVAILABLE",
        reason:
          seasonStartYear(name) < seasonStartYear(entry.existsFromSeason)
            ? `${name} is before catalog existsFromSeason ${entry.existsFromSeason}. No season id was invented.`
            : "The provider response did not include this season id.",
      });
    }
  }
  seasons.sort((left, right) => left.name.localeCompare(right.name));
  return seasons;
}

function toSeason(
  season: { id: string; year: number | string },
  entry: CompetitionCatalogEntry,
  startSeason: string,
  endSeason: string,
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
  if (seasonStartYear(formatted.name) < seasonStartYear(entry.existsFromSeason)) {
    return {
      name: formatted.name,
      providerSeasonId: season.id,
      providerYear: yearNumber,
      availability: "UNAVAILABLE",
      reason: `${formatted.name} is before catalog existsFromSeason ${entry.existsFromSeason}. The provider id was recorded and was not selected.`,
    };
  }
  const inRange = seasonInRange(formatted.name, startSeason, endSeason);
  return {
    name: formatted.name,
    providerSeasonId: season.id,
    providerYear: yearNumber,
    availability: inRange ? "AVAILABLE" : "OUT_OF_RANGE",
    reason: inRange ? null : "The season is outside the configured year range.",
  };
}

