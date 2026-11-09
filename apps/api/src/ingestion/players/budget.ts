import { LEAGUE_PLAYERS_PAGE_SIZE } from "./fields.js";

export interface RequestEstimate {
  minimum: number;
  maximum: number | null;
  notes: string[];
}

export interface PlayerRequestBudget {
  pageSize: number;
  leaguePlayerRequests: RequestEstimate;
  individualPlayerRequests: RequestEstimate;
  matchDetailRequests: RequestEstimate;
  historicalSnapshotRequests: RequestEstimate;
  currentSeasonRefreshRequests: RequestEstimate;
  oneLeagueSeason: RequestEstimate;
  fiveCurrentLeagues: RequestEstimate;
  historicalFiveLeagues: RequestEstimate;
}

export function estimatePlayerRequests(input: {
  selectedSeasons: number;
  currentSeasons: number;
  historicalSeasons: number;
  includeIndividualPlayers: boolean;
  includeMatchDetails: boolean;
  historicalSnapshots: boolean;
  snapshotsPerSeason: number;
  maxPages: number;
  knownPlayerCount: number | null;
  knownMatchCount: number | null;
}): PlayerRequestBudget {
  const pageSize = LEAGUE_PLAYERS_PAGE_SIZE;
  const pagesFor = (players: number | null, seasons: number): RequestEstimate => {
    if (seasons === 0) {
      return { minimum: 0, maximum: 0, notes: ["No seasons are selected."] };
    }
    if (players === null) {
      return {
        minimum: seasons,
        maximum: seasons * input.maxPages,
        notes: [
          `The documented page size is ${pageSize}. The player count is unknown, so the minimum is one request per season and the configured maximum is ${input.maxPages} pages.`,
          "A run that stops at maxPages before pager.max_page stays PARTIAL.",
        ],
      };
    }
    const pages = Math.max(1, Math.ceil(players / pageSize));
    const capped = Math.min(pages, input.maxPages);
    return {
      minimum: seasons * capped,
      maximum: seasons * capped,
      notes: pages > input.maxPages ? [`The player count needs ${pages} pages, above maxPages ${input.maxPages}.`] : [],
    };
  };
  const league = pagesFor(input.knownPlayerCount, input.selectedSeasons);
  const individual: RequestEstimate = input.includeIndividualPlayers
    ? {
        minimum: input.knownPlayerCount ?? 0,
        maximum: input.knownPlayerCount,
        notes: [
          "player-stats is one request per player. The season endpoint is the bulk source, so this path stays off unless explicitly enabled.",
          input.knownPlayerCount === null ? "The player count is unknown, so the individual request count is unknown." : "Count uses the known player total.",
        ],
      }
    : { minimum: 0, maximum: 0, notes: ["Individual player requests are disabled."] };
  if (input.includeIndividualPlayers && input.knownPlayerCount === null) {
    individual.maximum = null;
  }
  const matches: RequestEstimate = input.includeMatchDetails
    ? {
        minimum: input.knownMatchCount ?? 0,
        maximum: input.knownMatchCount,
        notes: [
          "Match details are not part of the default import. The endpoint path was not confirmed offline.",
          input.knownMatchCount === null ? "The match count is unknown." : "One request per stored match when a path is configured.",
        ],
      }
    : { minimum: 0, maximum: 0, notes: ["Match detail requests are disabled."] };
  if (input.includeMatchDetails && input.knownMatchCount === null) {
    matches.maximum = null;
  }
  const historical = input.historicalSnapshots
    ? scale(pagesFor(input.knownPlayerCount, input.historicalSeasons), input.snapshotsPerSeason, "Each historical snapshot repeats the league-players pages. max_time behavior is UNVERIFIED, so these requests are not made by the default plan.")
    : { minimum: 0, maximum: 0, notes: ["Historical max_time snapshots are disabled until their semantics are verified."] };
  const current = pagesFor(input.knownPlayerCount, input.currentSeasons);
  return {
    pageSize,
    leaguePlayerRequests: league,
    individualPlayerRequests: individual,
    matchDetailRequests: matches,
    historicalSnapshotRequests: historical,
    currentSeasonRefreshRequests: current,
    oneLeagueSeason: pagesFor(input.knownPlayerCount, 1),
    fiveCurrentLeagues: pagesFor(input.knownPlayerCount, 5),
    historicalFiveLeagues: pagesFor(input.knownPlayerCount, 5 * 10),
  };
}

function scale(estimate: RequestEstimate, factor: number, note: string): RequestEstimate {
  return {
    minimum: estimate.minimum * factor,
    maximum: estimate.maximum === null ? null : estimate.maximum * factor,
    notes: [...estimate.notes, note],
  };
}

export const RECOMMENDED_FIRST_IMPORT = {
  competitions: 1,
  seasons: ["2026/2027"],
  leagues: ["Premier League"],
  includeStats: true,
  includeIndividualPlayers: false,
  includeMatchDetails: false,
  historicalSnapshots: false,
  maxPages: 1,
  maxRequests: 1,
  reason:
    "One current-season league-players page confirms the subscribed response shape before any historical or per-player requests. The page stays PARTIAL until a later authorized run raises maxPages.",
};
