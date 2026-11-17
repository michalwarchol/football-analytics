import type { SnapshotCoverage, ValidationCheck, ValidationStatus } from "../max-time-experiment/types.js";

export const RESEARCH_DATASET_VERSION = "player-research-1";
export const RESEARCH_BUILDER_VERSION = "5.3b.2a";

/** Provenance labels this dataset is allowed to store. Promotion between them is explicit and currently never applied. */
export type ResearchProvenance =
  | "CURRENT_OBSERVATION"
  | "RECONSTRUCTED_HISTORICAL_SNAPSHOT"
  | "CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION"
  | "VERIFIED_CONTEMPORANEOUS_OBSERVATION";

export type MembershipClassification = "OBSERVED_CLUB_IDENTIFIER" | "UNRESOLVED_MEMBERSHIP";

export type PopulationClaim = "COMPLETE" | "DIAGNOSTIC_PARTIAL" | "WITHHELD_INCOMPLETE";

export const RESEARCH_STATISTIC_FIELDS = [
  "appearances",
  "minutesPlayed",
  "minutesHome",
  "minutesAway",
  "goals",
  "assists",
  "yellowCards",
  "redCards",
  "cleanSheets",
  "goalsConceded",
] as const;

export type ResearchStatisticField = (typeof RESEARCH_STATISTIC_FIELDS)[number];

export interface ResearchStatistics {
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
}

export interface MembershipProjection {
  rawClubTeamId: string | null;
  rawLoanTeamId: string | null;
  normalizedClubTeamId: string | null;
  normalizedLoanTeamId: string | null;
  classification: MembershipClassification;
  unresolvedReason: "PROVIDER_CLUB_ID_ZERO" | "MISSING_CLUB_ID" | null;
  providerTeamIdMeaning: "OBSERVED_SNAPSHOT_IDENTIFIER" | "UNRESOLVED";
  verifiedDatedMembership: false;
  verifiedTransfer: false;
  suspectedClubChange: boolean;
  note: string;
}

/**
 * One research row. `trainingEligible` and `productionEligible` are literal false so a
 * valid JSON file cannot be treated as a production training extract.
 */
export interface ResearchPlayerRecord {
  provider: "footystats";
  providerPlayerId: string;
  providerSeasonId: string;
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  providerCompetitionId: string | null;
  internalPlayerId: null;
  identityMapping: "NOT_JOINED_PRODUCTION_TABLES_WERE_NOT_READ";
  playerName: string;
  nameMissing: boolean;
  teamId: null;
  providerTeamId: string | null;
  requestedCutoff: string;
  maxTimeParameter: string;
  fetchedAt: string;
  firstObservedAt: null;
  publishedAt: null;
  snapshotProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
  provenancePromoted: false;
  historicalValidationStatus: ValidationStatus;
  statistics: ResearchStatistics;
  rawLastMatchTimestamp: number | null;
  lastMatchTimestampInvalid: boolean;
  membership: MembershipProjection;
  normalizationIssues: string[];
  lineage: {
    sourceFile: string;
    sourcePage: number;
    sourceChecksum: string;
    ingestionTimestamp: string;
    researchDatasetVersion: typeof RESEARCH_DATASET_VERSION;
  };
  trainingEligible: false;
  productionEligible: false;
}

export interface SourcePageRef {
  sourceFile: string;
  page: number;
  checksum: string;
  fetchedAt: string;
  playerCount: number;
  provider: string;
}

export interface FieldStat {
  nonNull: number;
  nullCount: number;
  zeroCount: number | null;
  nonNullPercentage: number | null;
}

export interface FieldCompletenessCutoff {
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  providerSeasonId: string;
  label: "A" | "B";
  requestedCutoff: string;
  coverage: SnapshotCoverage;
  populationClaim: PopulationClaim;
  includedInResearchDataset: boolean;
  players: number;
  validPlayerIds: number;
  duplicatePlayerIds: string[];
  missingPlayerIds: number;
  fields: Record<ResearchStatisticField | "lastMatchAt" | "playerName" | "providerTeamId", FieldStat>;
  unresolvedClubMemberships: number;
  missingLastMatchAt: number;
  rawLastMatchTimestampZero: number;
  appearancesWithMissingLastMatchAt: number;
  playersWithChronologicalAnomalies: number;
  chronologicalAnomalyEvents: number;
}

export interface ClubIdentifierChange {
  providerPlayerId: string;
  earlierRawClubId: string | null;
  laterRawClubId: string | null;
  earlierCutoff: string;
  laterCutoff: string;
  verifiedTransfer: false;
  classification: "SUSPECTED_CLUB_CHANGE" | "UNRESOLVED_CLUB_ID_LATER_OBSERVED";
  note: string;
}

export interface CurrentObservationCatalog {
  includedInResearchRecords: false;
  relabeled: false;
  provenance: "CURRENT_OBSERVATION" | null;
  status: "RETAINED_IN_PRODUCTION" | "UNVERIFIED";
  collectionDate: string | null;
  reportedPlayerCount: number | null;
  fetchedAt: string | null;
  firstObservedAt: string | null;
  publishedAt: null;
  sourceReport: string | null;
  trainingEligible: false;
  note: string;
}

export interface ResearchSnapshotFile {
  datasetVersion: typeof RESEARCH_DATASET_VERSION;
  builderVersion: typeof RESEARCH_BUILDER_VERSION;
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  providerSeasonId: string;
  label: "A" | "B";
  requestedCutoff: string;
  maxTimeParameter: string;
  fetchedAt: string | null;
  firstObservedAt: null;
  publishedAt: null;
  snapshotProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
  provenancePromoted: false;
  historicalValidationStatus: ValidationStatus;
  coverage: SnapshotCoverage;
  populationClaim: PopulationClaim;
  trainingEligible: false;
  productionEligible: false;
  providerRequestDuringBuild: false;
  sourcePages: SourcePageRef[];
  records: ResearchPlayerRecord[];
}

export interface SeasonValidationReport {
  competitionKey: string;
  seasonName: string;
  providerSeasonId: string;
  status: ValidationStatus;
  provenancePromotion: {
    applied: false;
    storedProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
    notApplied: ["CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION", "VERIFIED_CONTEMPORANEOUS_OBSERVATION"];
    reason: string;
  };
  checks: ValidationCheck[];
  clubIdentifierChanges: ClubIdentifierChange[];
  verifiedTransfers: [];
  cumulativeDecreasePlayerIds: string[];
  statisticalComparison: {
    playersCompared: number;
    playersWithChangedStatistics: number;
    playersWithUnchangedStatistics: number;
    playersExcludedForMissingValues: number;
    totalFieldChanges: number;
    changesByField: Record<string, number>;
  } | null;
  matchLevelEvidence: "UNVERIFIED";
  publicationEvidence: "UNVERIFIED";
  trainingEligible: false;
}

export const RESEARCH_LIMITATIONS = [
  "A requested max_time cutoff is not a provider publication time.",
  "fetchedAt is the time the stored experiment response was downloaded. It is not the historical observation time.",
  "publishedAt is null because the provider body did not supply a publication time. This builder does not fabricate one.",
  "Passing checksum, pagination, and cumulative-order checks does not promote a snapshot to CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION or VERIFIED_CONTEMPORANEOUS_OBSERVATION.",
  "Provider club id 0 is an unresolved membership in this projection only. The production normalizer is unchanged, and a later nonzero club id is not a verified transfer.",
  "No dated team membership and no player-match participation were joined. Fixture kickoffs are not player appearances.",
  "internalPlayerId and teamId are null because production identity tables were not read.",
  "The dataset is not eligible for production training or prospective prediction.",
  "The stored 2026-11-09 current observation stays CURRENT_OBSERVATION in the production tables and is not copied into these snapshots.",
] as const;

export interface ResearchGeneration {
  generatedAt: string;
  providerRequests: 0;
  httpRequests: 0;
  productionTablesMutated: false;
  prospectivePredictionsModified: false;
  trainingDatasetsModified: false;
  trainingEligible: false;
  activeModelsModified: false;
}

export interface ResearchManifest {
  datasetVersion: typeof RESEARCH_DATASET_VERSION;
  builderVersion: typeof RESEARCH_BUILDER_VERSION;
  generation: ResearchGeneration;
  content: {
    algorithm: "sha256";
    checksum: string;
    excludes: ["generation.generatedAt"];
  };
  competitions: string[];
  seasons: Array<{
    competitionKey: string;
    seasonName: string;
    providerSeasonId: string;
    validationStatus: ValidationStatus;
    cutoffs: string[];
    playerRecordCount: number;
    coverage: Array<{ requestedCutoff: string; coverage: SnapshotCoverage; populationClaim: PopulationClaim; players: number }>;
  }>;
  sources: Array<{ sourceFile: string; checksum: string; checksumValid: boolean }>;
  validationStatus: ValidationStatus;
  knownLimitations: typeof RESEARCH_LIMITATIONS;
  trainingEligible: false;
  productionEligible: false;
}
