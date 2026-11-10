export type ValidationStatus = "PASS" | "FAIL" | "PARTIAL" | "UNVERIFIED";

export type SnapshotLabel = "A" | "B" | "C";

export type SnapshotCoverage =
  | "COMPLETE"
  | "PAGE_1_ONLY"
  | "PARTIAL_PAGES"
  | "STORED_COMPLETE"
  | "STORED_PARTIAL"
  | "INCONSISTENT"
  | "NOT_LOADED";

export interface ExperimentPlayer {
  externalPlayerId: string;
  appearances: number | null;
  minutesPlayed: number | null;
  minutesHome: number | null;
  minutesAway: number | null;
  goals: number | null;
  assists: number | null;
  yellowCards: number | null;
  redCards: number | null;
  cleanSheets: number | null;
  goalsConceded: number | null;
  lastMatchAt: string | null;
  lastMatchTimestampInvalid: boolean;
  clubTeamId: string | null;
  loanTeamId: string | null;
  detailedKeys: string[];
  issues: string[];
  observationSource: "PROVIDER_PAGE" | "RAW_PAYLOAD" | "NORMALIZED_COLUMNS";
}

export interface PagePagination {
  currentPage: number | null;
  maxPage: number | null;
  resultsPerPage: number | null;
  totalResults: number | null;
  returnedCount: number;
  /** Page number this response was asked for. Defaults to 1 for a single stored page. */
  requestedPage?: number;
}

export interface ExperimentSnapshot {
  label: SnapshotLabel;
  role: "REQUESTED_MAX_TIME" | "STORED_CURRENT_OBSERVATION";
  requestedCutoff: string | null;
  maxTimeParameter: string | null;
  fetchedAt: string | null;
  firstObservedAt: string | null;
  publishedAt: string | null;
  provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" | "CURRENT_OBSERVATION";
  semantics: "UNVERIFIED";
  coverage: SnapshotCoverage;
  pageRequested: number | null;
  pagesLoaded: number[];
  pageAudits: PagePagination[];
  pagination: PagePagination | null;
  players: ExperimentPlayer[];
  missingPlayerIds: number;
  duplicatePlayerIds: string[];
  identityMismatches: string[];
  providerRequest: boolean;
}

export interface SeasonFixture {
  kickoffTime: string;
  status: string;
  providerMatchId: string | null;
  homeTeamExternalId?: string | null;
  awayTeamExternalId?: string | null;
}

/** One stored player-match row. Null statistic fields stay null and are not summed as zero. */
export interface PlayerMatchEvidence {
  externalPlayerId: string;
  kickoffTime: string;
  teamExternalId: string | null;
  minutesPlayed: number | null;
  goals: number | null;
  assists: number | null;
  yellowCards: number | null;
  redCards: number | null;
}

export interface DatedMembership {
  externalPlayerId: string;
  externalTeamId: string;
  membershipKind: "CONTRACT" | "LOAN" | "UNKNOWN";
  validFrom: string | null;
  validTo: string | null;
  boundariesKnown: boolean;
}

export interface FirstAppearance {
  externalPlayerId: string;
  firstKickoff: string;
}

export interface KnownTransfer {
  externalPlayerId: string;
  toClubId: string;
  transferAt: string;
}

export interface PremierLeagueSeasonRef {
  competitionName: "Premier League";
  country: "England";
  seasonName: string;
  providerSeasonId: string;
  internalSeasonId: string;
}

export type SeasonResolution =
  | { status: "FOUND"; season: PremierLeagueSeasonRef }
  | { status: "MISSING"; reason: string }
  | { status: "AMBIGUOUS"; reason: string }
  | { status: "UNAVAILABLE"; reason: string };

export interface StoredCurrentObservation {
  snapshot: ExperimentSnapshot | null;
  collectionDate: "2026-11-09";
  playersOnCollectionDate: number;
  playersFromOtherObservationDates: number;
  otherProvenanceRowsLeftUntouched: number;
  reclassifiedCurrentObservations: 0;
  timestampRewrites: 0;
}

export interface ValidationCheck {
  id: string;
  status: ValidationStatus;
  count: number;
  examples: string[];
  detail: string;
}

export interface MaxTimeExperimentReadModel {
  premierLeagueSeason(): Promise<SeasonResolution>;
  currentObservation(season: PremierLeagueSeasonRef): Promise<StoredCurrentObservation>;
  fixtures(internalSeasonId: string): Promise<SeasonFixture[]>;
  firstAppearances(internalSeasonId: string): Promise<FirstAppearance[]>;
  matchParticipation(internalSeasonId: string): Promise<PlayerMatchEvidence[]>;
  datedMemberships(internalSeasonId: string): Promise<DatedMembership[]>;
}
