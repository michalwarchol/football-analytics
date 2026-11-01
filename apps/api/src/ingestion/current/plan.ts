import type { CurrentSeasonConfig } from "./config.js";
import type { DiscoveredCompetition, SeasonDiscoveryManifest } from "../historical/discovery.js";

export type CurrentAvailability =
  | "AVAILABLE"
  | "UNAVAILABLE"
  | "NOT_IN_MANIFEST"
  | "AMBIGUOUS"
  | "MANIFEST_MISSING";

export interface PlannedCompetition {
  name: string;
  country: string | null;
  kind: "LEAGUE" | "CUP";
  availability: CurrentAvailability;
  providerName: string | null;
  providerSeasonId: string | null;
  reason: string | null;
}

export interface CurrentSeasonPlan {
  provider: "footystats";
  season: string;
  dryRun: true;
  refreshCompleted: boolean;
  leagueManifestFound: boolean;
  cupManifestFound: boolean;
  competitions: PlannedCompetition[];
  estimatedRequests: number;
  notes: string[];
}

export function buildCurrentSeasonPlan(input: {
  config: CurrentSeasonConfig;
  leagueManifest: SeasonDiscoveryManifest | null;
  cupManifest: SeasonDiscoveryManifest | null;
}): CurrentSeasonPlan {
  const notes = [
    "This plan does not call the provider and does not invent fixtures.",
    "A competition missing from the discovery manifest stays unavailable until an explicit discovery run sees it.",
    "Completed checkpoints are refreshed on execute because current-season scores, statuses, and kickoffs change.",
    "Odds are not requested by the current-season configuration.",
  ];
  const leagues = input.config.leagues.map((league) =>
    describeCompetition({
      name: league.name,
      country: league.country,
      kind: "LEAGUE",
      manifest: input.leagueManifest,
      season: input.config.season,
    }),
  );
  const cups = input.config.cups.map((name) =>
    describeCompetition({
      name,
      country: null,
      kind: "CUP",
      manifest: input.cupManifest,
      season: input.config.season,
    }),
  );
  const competitions = [...leagues, ...cups];
  return {
    provider: "footystats",
    season: input.config.season,
    dryRun: true,
    refreshCompleted: input.config.refreshCompleted,
    leagueManifestFound: input.leagueManifest !== null,
    cupManifestFound: input.cupManifest !== null,
    competitions,
    estimatedRequests: competitions.filter((item) => item.availability === "AVAILABLE").length,
    notes,
  };
}

function describeCompetition(input: {
  name: string;
  country: string | null;
  kind: "LEAGUE" | "CUP";
  manifest: SeasonDiscoveryManifest | null;
  season: string;
}): PlannedCompetition {
  if (input.manifest === null) {
    return {
      name: input.name,
      country: input.country,
      kind: input.kind,
      availability: "MANIFEST_MISSING",
      providerName: null,
      providerSeasonId: null,
      reason: "Discovery manifest is not on disk. No season id was invented.",
    };
  }
  const matches = input.manifest.competitions.filter((competition) => sameCompetition(competition, input.name, input.country));
  if (matches.length === 0) {
    return {
      name: input.name,
      country: input.country,
      kind: input.kind,
      availability: "NOT_IN_MANIFEST",
      providerName: null,
      providerSeasonId: null,
      reason: `The manifest has no row for ${input.name}.`,
    };
  }
  if (matches.length > 1 || matches.some((competition) => competition.availability === "AMBIGUOUS")) {
    return {
      name: input.name,
      country: input.country,
      kind: input.kind,
      availability: "AMBIGUOUS",
      providerName: null,
      providerSeasonId: null,
      reason: "More than one provider row matches this competition.",
    };
  }
  const competition = matches[0]!;
  if (competition.availability !== "MATCHED" || !competition.competitionExternalId) {
    return {
      name: input.name,
      country: competition.country,
      kind: input.kind,
      availability: "NOT_IN_MANIFEST",
      providerName: null,
      providerSeasonId: null,
      reason: competition.availability === "NOT_FOUND" ? "Provider list did not contain this competition." : "Competition was not matched.",
    };
  }
  const season = competition.seasons.find((item) => item.name === input.season);
  if (!season) {
    return {
      name: input.name,
      country: competition.country,
      kind: input.kind,
      availability: "NOT_IN_MANIFEST",
      providerName: competition.name,
      providerSeasonId: null,
      reason: `${input.season} is not in the discovery manifest.`,
    };
  }
  if (season.availability !== "AVAILABLE" || !season.providerSeasonId) {
    return {
      name: input.name,
      country: competition.country,
      kind: input.kind,
      availability: "UNAVAILABLE",
      providerName: competition.name,
      providerSeasonId: null,
      reason: season.reason ?? "The provider did not expose this season.",
    };
  }
  return {
    name: input.name,
    country: competition.country,
    kind: input.kind,
      availability: "AVAILABLE",
      providerName: competition.name,
      providerSeasonId: season.providerSeasonId,
    reason: null,
  };
}

function sameCompetition(competition: DiscoveredCompetition, name: string, country: string | null): boolean {
  const names = new Set([competition.name, competition.internalName, competition.providerLeagueName].filter((value): value is string => Boolean(value)));
  if (!names.has(name)) {
    return false;
  }
  if (country === null) {
    return true;
  }
  return competition.country === country;
}
