import { SAMPLE_SEED } from "./constants.js";

export type ValidationStratum =
  | "club_identifier_unresolved_or_changed"
  | "zero_appearances"
  | "goalkeeper_proxy"
  | "high_scoring"
  | "limited_minutes"
  | "regular_starter";

export const SAMPLE_QUOTAS: Record<ValidationStratum, number> = {
  club_identifier_unresolved_or_changed: 4,
  zero_appearances: 3,
  goalkeeper_proxy: 3,
  high_scoring: 3,
  limited_minutes: 3,
  regular_starter: 2,
};

const STRATUM_ORDER: readonly ValidationStratum[] = [
  "club_identifier_unresolved_or_changed",
  "zero_appearances",
  "goalkeeper_proxy",
  "high_scoring",
  "limited_minutes",
  "regular_starter",
];

export interface PilotPlayer {
  providerPlayerId: string;
  playerName: string;
  requestedCutoff: string;
  appearances: number | null;
  minutesPlayed: number | null;
  goals: number | null;
  assists: number | null;
  yellowCards: number | null;
  redCards: number | null;
  cleanSheets: number | null;
  goalsConceded: number | null;
  lastMatchAt: string | null;
  rawClubTeamId: string | null;
  membershipClassification: string;
  suspectedClubChange: boolean;
}

export interface IndependentReference {
  appearances: null;
  minutes: null;
  goals: null;
  assists: null;
  yellowCards: null;
  redCards: null;
  lastMatchAt: null;
  datedClubMembership: null;
}

export interface ValidationRow {
  providerPlayerId: string;
  playerName: string;
  clubIdentifier: string | null;
  earlierClubIdentifier: string | null;
  requestedCutoff: string;
  earlierRequestedCutoff: string | null;
  appearances: number | null;
  minutes: number | null;
  goals: number | null;
  assists: number | null;
  yellowCards: number | null;
  redCards: number | null;
  lastMatchAt: string | null;
  independentReference: IndependentReference;
  evidenceSource: string | null;
  evidenceDate: string | null;
  validationStatus: "UNVERIFIED" | "REFERENCE_PRESENT_NOT_COMPARED";
  eventChronologyStatus: "UNVERIFIED";
  publicationTimeStatus: "UNVERIFIED";
  stratum: ValidationStratum;
  verifiedTransfer: false;
  positionConfirmed: false;
  referenceValuesInvented: false;
}

export interface ValidationPilot {
  competition: "Premier League";
  season: "2022/2023";
  seed: number;
  stratificationCutoff: string | null;
  earlierCutoff: string | null;
  sampleSize: number;
  quotas: typeof SAMPLE_QUOTAS;
  stratumPopulations: Record<ValidationStratum, number>;
  verifiedTransfersIdentified: 0;
  playersOnlyInLaterSnapshot: number;
  unclassifiedPlayers: number;
  rows: ValidationRow[];
  samplingNote: string;
  definitionDifferences: string[];
  independentSources: IndependentSource[];
}

export interface IndependentSource {
  source: string;
  checked: string;
  usableForPremierLeague2022PlayerLogs: false;
  usableForDatedMembership: false;
  referenceValuesCopied: 0;
  note: string;
}

const EMPTY_REFERENCE: IndependentReference = {
  appearances: null,
  minutes: null,
  goals: null,
  assists: null,
  yellowCards: null,
  redCards: null,
  lastMatchAt: null,
  datedClubMembership: null,
};

export function buildValidationPilot(input: {
  earlier: PilotPlayer[];
  later: PilotPlayer[];
  earlierCutoff: string;
  laterCutoff: string;
  localPlayerMatchRows: number | null;
  localDatedMemberships: number | null;
  seed?: number;
}): ValidationPilot {
  const seed = input.seed ?? SAMPLE_SEED;
  const earlierById = new Map(input.earlier.map((player) => [player.providerPlayerId, player]));
  const classified = new Map<ValidationStratum, PilotPlayer[]>();
  for (const stratum of STRATUM_ORDER) {
    classified.set(stratum, []);
  }
  let onlyLater = 0;
  let unclassified = 0;
  for (const player of input.later) {
    const earlier = earlierById.get(player.providerPlayerId) ?? null;
    if (!earlier) {
      onlyLater += 1;
    }
    const stratum = classify(player, earlier);
    if (!stratum) {
      unclassified += 1;
      continue;
    }
    classified.get(stratum)?.push(player);
  }
  const rows: ValidationRow[] = [];
  const populations = emptyPopulations();
  for (const stratum of STRATUM_ORDER) {
    const pool = classified.get(stratum) ?? [];
    populations[stratum] = pool.length;
    const chosen = [...pool].sort((left, right) => sampleRank(seed, left.providerPlayerId) - sampleRank(seed, right.providerPlayerId) || left.providerPlayerId.localeCompare(right.providerPlayerId));
    for (const player of chosen.slice(0, SAMPLE_QUOTAS[stratum])) {
      const earlier = earlierById.get(player.providerPlayerId) ?? null;
      rows.push(toRow(player, earlier, stratum));
    }
  }
  return {
    competition: "Premier League",
    season: "2022/2023",
    seed,
    stratificationCutoff: input.laterCutoff,
    earlierCutoff: input.earlierCutoff,
    sampleSize: rows.length,
    quotas: SAMPLE_QUOTAS,
    stratumPopulations: populations,
    verifiedTransfersIdentified: 0,
    playersOnlyInLaterSnapshot: onlyLater,
    unclassifiedPlayers: unclassified,
    rows,
    samplingNote:
      "Players are classified on the later cutoff. A player enters the first matching stratum, then a seeded rank selects the quota. Players who match none of the rules are counted as unclassified and are not added to fill a quota. The seed does not prefer players whose statistics look easy to check. Absence from the earlier snapshot is not treated as a transfer. Position is not stored, so the goalkeeper stratum is a minutes profile, not a confirmed position. No verified mid-season transfer was identifiable from the stored rows.",
    definitionDifferences: DEFINITION_DIFFERENCES,
    independentSources: independentSources(input.localPlayerMatchRows, input.localDatedMemberships),
  };
}

export function attachEvidenceStatus(input: {
  reference: Partial<Record<keyof IndependentReference, number | string | null>>;
  evidenceSource: string | null;
  evidenceDate: string | null;
}): ValidationRow["validationStatus"] {
  const hasValue = Object.values(input.reference).some((value) => value !== null && value !== undefined);
  if (!hasValue || !input.evidenceSource || !input.evidenceDate) {
    return "UNVERIFIED";
  }
  return "REFERENCE_PRESENT_NOT_COMPARED";
}

function classify(later: PilotPlayer, earlier: PilotPlayer | null): ValidationStratum | null {
  if (clubIssue(later, earlier)) {
    return "club_identifier_unresolved_or_changed";
  }
  if (later.appearances === 0) {
    return "zero_appearances";
  }
  if (isGoalkeeperProxy(later)) {
    return "goalkeeper_proxy";
  }
  if (later.goals !== null && later.goals >= 10) {
    return "high_scoring";
  }
  if (
    later.appearances !== null &&
    later.minutesPlayed !== null &&
    later.appearances >= 1 &&
    later.appearances <= 5 &&
    later.minutesPlayed > 0 &&
    later.minutesPlayed < 450
  ) {
    return "limited_minutes";
  }
  if (later.appearances !== null && later.minutesPlayed !== null && later.appearances >= 20 && later.minutesPlayed >= 1800) {
    return "regular_starter";
  }
  return null;
}

function clubIssue(later: PilotPlayer, earlier: PilotPlayer | null): boolean {
  if (later.rawClubTeamId === null || later.rawClubTeamId === "0" || later.membershipClassification === "UNRESOLVED_MEMBERSHIP" || later.suspectedClubChange) {
    return true;
  }
  if (!earlier) {
    return false;
  }
  if (earlier.rawClubTeamId === null || earlier.rawClubTeamId === "0" || earlier.membershipClassification === "UNRESOLVED_MEMBERSHIP" || earlier.suspectedClubChange) {
    return true;
  }
  return earlier.rawClubTeamId !== later.rawClubTeamId;
}

/**
 * Players who were credited with exactly 90 minutes in every appearance, scored and assisted nothing,
 * and have double-digit goals conceded. Confirmed goalkeepers and never-substituted defenders can both match.
 */
function isGoalkeeperProxy(player: PilotPlayer): boolean {
  const appearances = player.appearances;
  const minutes = player.minutesPlayed;
  if (appearances === null || minutes === null || appearances < 10) {
    return false;
  }
  if (minutes !== appearances * 90) {
    return false;
  }
  if (player.goals !== 0 || player.assists !== 0) {
    return false;
  }
  if (player.goalsConceded === null || player.goalsConceded < 10) {
    return false;
  }
  return player.cleanSheets !== null && player.cleanSheets >= 1;
}

function toRow(later: PilotPlayer, earlier: PilotPlayer | null, stratum: ValidationStratum): ValidationRow {
  return {
    providerPlayerId: later.providerPlayerId,
    playerName: later.playerName,
    clubIdentifier: later.rawClubTeamId,
    earlierClubIdentifier: earlier?.rawClubTeamId ?? null,
    requestedCutoff: later.requestedCutoff,
    earlierRequestedCutoff: earlier?.requestedCutoff ?? null,
    appearances: later.appearances,
    minutes: later.minutesPlayed,
    goals: later.goals,
    assists: later.assists,
    yellowCards: later.yellowCards,
    redCards: later.redCards,
    lastMatchAt: later.lastMatchAt,
    independentReference: { ...EMPTY_REFERENCE },
    evidenceSource: null,
    evidenceDate: null,
    validationStatus: "UNVERIFIED",
    eventChronologyStatus: "UNVERIFIED",
    publicationTimeStatus: "UNVERIFIED",
    stratum,
    verifiedTransfer: false,
    positionConfirmed: false,
    referenceValuesInvented: false,
  };
}

export function sampleRank(seed: number, playerId: string): number {
  let hash = (2166136261 ^ seed) >>> 0;
  for (let index = 0; index < playerId.length; index += 1) {
    hash ^= playerId.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function emptyPopulations(): Record<ValidationStratum, number> {
  return {
    club_identifier_unresolved_or_changed: 0,
    zero_appearances: 0,
    goalkeeper_proxy: 0,
    high_scoring: 0,
    limited_minutes: 0,
    regular_starter: 0,
  };
}

const DEFINITION_DIFFERENCES = [
  "FootyStats minutes in this dataset are often an exact multiple of 90. That pattern is consistent with a statutory 90 minutes and is not evidence that added time was included. An independent log that includes stoppage time can be higher without either source being a data error.",
  "Appearances are the provider total. The research row does not say whether a one-minute substitute counts. A source that counts starts only will disagree.",
  "A second yellow that becomes a red card may be stored as a yellow and a red, or only as a red, depending on the source. The stored fields are not accompanied by a counting note.",
  "Goals and assists do not say whether an own goal or a penalty is included.",
  "A raw last_match_timestamp of 0 is stored as null. It is not the Unix epoch and it is not a match at 1970-01-01.",
  "The club id on a row is the identifier in that response. It is not a dated membership and it is not a transfer date.",
  "Event chronology and publication time are separate. A last-match timestamp at or before the requested cutoff does not show that the provider published the totals before that cutoff.",
];

function independentSources(playerMatchRows: number | null, datedMemberships: number | null): IndependentSource[] {
  return [
    {
      source: "Local PlayerMatchStatistics and PlayerTeamMembership for Premier League 2022/2023",
      checked: "Read-only count during this command when a database connection is supplied. A missing connection leaves the counts null.",
      usableForPremierLeague2022PlayerLogs: false,
      usableForDatedMembership: false,
      referenceValuesCopied: 0,
      note: `Player-match rows observed: ${playerMatchRows === null ? "not read" : playerMatchRows}. Memberships with a non-null validFrom observed: ${datedMemberships === null ? "not read" : datedMemberships}. A zero count is an absence of local evidence. It is not a reference statistic.`,
    },
    {
      source: "StatsBomb open data competitions.json",
      checked: "Public competition index retrieved on 2026-11-17. Premier League seasons listed there were 2003/2004 and 2015/2016.",
      usableForPremierLeague2022PlayerLogs: false,
      usableForDatedMembership: false,
      referenceValuesCopied: 0,
      note: "Premier League 2022/2023 is not in that index, so no event file was downloaded and no player total was copied. The user agreement also limits commercial use. Ligue 1 2022/2023 is a different competition and was not used as a substitute.",
    },
    {
      source: "football-data.co.uk",
      checked: "Documented scope is match results and odds, not player match logs.",
      usableForPremierLeague2022PlayerLogs: false,
      usableForDatedMembership: false,
      referenceValuesCopied: 0,
      note: "Match scores cannot confirm appearances, minutes, goals, assists, cards, or club membership dates.",
    },
    {
      source: "Wikidata, FBref, Transfermarkt, Understat, and the Premier League website",
      checked: "Not requested. No page body was stored.",
      usableForPremierLeague2022PlayerLogs: false,
      usableForDatedMembership: false,
      referenceValuesCopied: 0,
      note: "A name on a public page is not a reviewed link to a provider player id. Copying those numbers into this repository was not authorized. Reference cells stay null.",
    },
  ];
}
