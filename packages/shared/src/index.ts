export type MatchStatus =
  | "SCHEDULED"
  | "LIVE"
  | "FINISHED"
  | "POSTPONED"
  | "CANCELLED"
  | "ABANDONED"
  | "UNKNOWN";

export type CompetitionType = "LEAGUE" | "CUP" | "INTERNATIONAL" | "OTHER";

export type CompetitionCategory =
  | "DOMESTIC_LEAGUE"
  | "DOMESTIC_CUP"
  | "DOMESTIC_LEAGUE_CUP"
  | "EUROPEAN_CUP"
  | "EUROPEAN_QUALIFICATION"
  | "DOMESTIC_SUPER_CUP"
  | "OTHER";

export type IngestionStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "PARTIAL";

export interface Page<T> {
  data: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages?: number;
  hasNext?: boolean;
  hasPrevious?: boolean;
}

export interface CompetitionSummary {
  id: string;
  name: string;
  country: string;
  type: CompetitionType;
  category: CompetitionCategory | null;
  seasonCount: number;
  seasons: Array<{ id: string; name: string }>;
}

export interface SeasonSummary {
  id: string;
  competitionId: string;
  name: string;
  startDate: string | null;
  endDate: string | null;
  matchCount: number;
}

export interface TeamSummary {
  id: string;
  name: string;
  shortName: string | null;
  country: string | null;
  foundedYear: number | null;
}

export interface TeamDetail extends TeamSummary {
  matchCount: number;
}

export interface MatchListItem {
  id: string;
  kickoffTime: string;
  kickoffPrecision: "INSTANT" | "DATE_ONLY" | "CLOCK_WITHOUT_ZONE";
  status: MatchStatus;
  homeGoals: number | null;
  awayGoals: number | null;
  venue: string | null;
  round: string | null;
  competition: {
    id: string;
    name: string;
    country: string;
  };
  season: {
    id: string;
    name: string;
  };
  homeTeam: {
    id: string;
    name: string;
  };
  awayTeam: {
    id: string;
    name: string;
  };
}

export interface MatchStatistic {
  teamId: string;
  teamName: string;
  dataSourceId: string;
  dataSourceIdentifier: string;
  possession: number | null;
  shots: number | null;
  shotsOnTarget: number | null;
  corners: number | null;
  fouls: number | null;
  yellowCards: number | null;
  redCards: number | null;
  xG: number | null;
  xGA: number | null;
}

export interface MatchDetail extends MatchListItem {
  statistics: MatchStatistic[];
  oddsSnapshotCount: number;
}

export interface DataSourceSummary {
  id: string;
  name: string;
  identifier: string;
  description: string | null;
  ingestionRunCount: number;
  lastRun: IngestionRunSummary | null;
}

export interface IngestionRunSummary {
  id: string;
  dataSourceId: string;
  dataSourceIdentifier: string;
  dataSourceName: string;
  status: IngestionStatus;
  startedAt: string;
  completedAt: string | null;
  processedRecords: number;
  insertedRecords: number;
  updatedRecords: number;
  skippedRecords: number;
  failedRecords: number;
  errorMessage: string | null;
}

export interface OverviewStatistics {
  competitions: number;
  seasons: number;
  teams: number;
  matches: number;
  finishedMatches: number;
  upcomingMatches: number;
  oddsSnapshots: number;
  lastSuccessfulIngestion: {
    id: string;
    completedAt: string | null;
    dataSourceIdentifier: string;
    dataSourceName: string;
  } | null;
}

export interface HealthResponse {
  status: "ok" | "degraded";
  database: "up" | "down";
  timestamp: string;
  service: "football-analytics-api";
}

export type PredictionTiming = "ON_TIME" | "LATE";
export type PredictionRecordStatus = "ACTIVE" | "SUPERSEDED" | "INVALIDATED";
export type FreshnessStatus = "FRESH" | "STALE" | "MISSING" | "UNVERIFIED" | "BLOCKED";

export interface UpcomingFixture {
  id: string;
  kickoffTime: string;
  kickoffPrecision: "INSTANT" | "DATE_ONLY" | "CLOCK_WITHOUT_ZONE";
  status: MatchStatus;
  competition: { id: string; name: string; country: string };
  season: { id: string; name: string };
  homeTeam: { id: string; name: string };
  awayTeam: { id: string; name: string };
  predictions: PredictionSummary[];
}

export interface PredictionSummary {
  id: string;
  origin: "PROSPECTIVE";
  matchId: string;
  competitionName: string;
  homeTeamName: string;
  awayTeamName: string;
  matchStatus: MatchStatus;
  modelName: string;
  modelVersion: string;
  predictionRole: "PRIMARY" | "SHADOW";
  policyName: string;
  timing: PredictionTiming;
  recordStatus: PredictionRecordStatus;
  freshnessStatus: FreshnessStatus;
  predictionReadiness: "READY" | "DEGRADED" | "BLOCKED";
  createdAt: string;
  predictionCutoff: string;
  scheduledKickoffTime: string;
  actualLeadHours: number;
  homeWinProbability: number;
  drawProbability: number;
  awayWinProbability: number;
  actualResult: { homeGoals: number; awayGoals: number } | null;
  actualOutcome: "H" | "D" | "A" | null;
  resultStatus: MatchStatus | null;
  evaluationEligible: boolean | null;
  matchesActiveFilter?: boolean;
}

export interface FixtureModelComparison {
  modelName: string;
  modelVersion: string;
  predictionRole: "PRIMARY" | "SHADOW";
  policyName: string;
  logLoss: number | null;
  brierScore: number | null;
  argmax: "H" | "D" | "A" | null;
  correct: boolean | null;
  createdAt: string;
  actualLeadHours: number;
  freshnessStatus: FreshnessStatus;
}

export interface UpcomingPredictionOpportunity {
  matchId: string;
  competition: string;
  homeTeam: string;
  awayTeam: string;
  kickoffTime: string;
  kickoffTimeWarsaw: string;
  status: string;
  hoursUntilKickoff: number;
  eligibility: "eligible" | "too_early" | "too_close_to_kickoff" | "invalid_fixture_status";
  eligibilityReason: string;
  eligibleFrom: string;
  eligibleUntil: string;
  eligibleFromWarsaw: string;
  eligibleUntilWarsaw: string;
  predictionExists: boolean;
  existingPolicy: string | null;
  existingModelVersions: string[];
  rescheduled: boolean;
}

export interface UpcomingPredictionReport {
  policyName: string;
  currentlyEligible: number;
  fixtures: UpcomingPredictionOpportunity[];
  recommendation: string;
  scheduledAutomatically: false;
}

export type FixtureEvaluationStatus = "evaluated" | "pending" | "not_evaluable";
export type FixtureSupersessionStatus = "active" | "partially_superseded" | "superseded";

export interface PredictionFixtureGroup {
  groupId: string;
  matchId: string;
  competitionId: string;
  competitionName: string;
  seasonName: string;
  homeTeamName: string;
  awayTeamName: string;
  kickoffTime: string;
  scheduledKickoffTime: string;
  policyName: string;
  matchStatus: MatchStatus;
  actualResult: { homeGoals: number; awayGoals: number } | null;
  actualOutcome: "H" | "D" | "A" | null;
  pending: boolean;
  evaluationStatus: FixtureEvaluationStatus;
  exclusionReason: string | null;
  predictionCount: number;
  activeModelCount: number;
  modelVersions: string[];
  missingModelVersions: string[];
  dataFreshness: FreshnessStatus | null;
  supersessionStatus: FixtureSupersessionStatus;
  predictions: PredictionSummary[];
  comparison: FixtureModelComparison[];
}

export interface FixtureGroupPage extends Page<PredictionFixtureGroup> {
  totalPages: number;
  hasNext: boolean;
  hasPrevious: boolean;
  totalPredictionRows: number;
  countUnit: "fixture_groups";
}

export interface ProspectiveLedgerSummary {
  policyName: string | null;
  operationalPolicy: string;
  policiesInResult: string[];
  filtersIndependentOfPage: true;
  fixtureGroups: number;
  uniqueMatches: number;
  predictionRows: number;
  completedFixtures: number;
  pendingFixtures: number;
  unresolvedFixtures: number;
  fullModelCoverageFixtures: number;
  incompleteModelCoverageFixtures: number;
  availableModelVersions: Array<{
    modelName: string;
    modelVersion: string;
    predictionRole: "PRIMARY" | "SHADOW";
    policyName: string;
  }>;
  modelPerformance: Array<{
    modelName: string;
    modelVersion: string;
    predictionRole: "PRIMARY" | "SHADOW";
    policyName: string;
    evaluatedFixtures: number;
    predictionRows: number;
    logLoss: number | null;
    brierScore: number | null;
    accuracy: number | null;
    sampleLimitation: string;
  }>;
  populationsDiffer: boolean;
  countUnits: {
    fixtureGroups: "match_policy_and_scheduled_kickoff";
    uniqueMatches: "match_id";
    predictionRows: "prediction_rows";
    completedFixtures: "fixture_groups_with_an_eligible_outcome";
    pendingFixtures: "fixture_groups_still_scheduled_live_or_postponed";
    fullModelCoverageFixtures: "fixture_groups_with_four_active_model_versions";
  };
  statement: string;
}

export interface DeployedModelSummary {
  id: string;
  name: string;
  version: string;
  datasetVariant: string;
  featureSchemaVersion: string;
  artifactFingerprint: string;
  frozenAt: string;
  trainingPeriod: unknown;
}

export interface ProspectiveEvaluationSummary {
  kind: "prospective";
  policyName: string;
  eligiblePredictions: number;
  completedMatches: number;
  pending: number;
  excluded: number;
  perModel: Array<{
    modelName: string;
    modelVersion: string | null;
    predictionRole: "PRIMARY" | "SHADOW" | null;
    policyName: string;
    matches: number;
    predictionRows: number;
    logLoss: number | null;
    brierScore: number | null;
    accuracy: number | null;
  }>;
  pendingPredictionRows: number;
  ambiguousModelVersions: number;
  comparisonMatches: number;
  unverifiedPredictions: number;
  stalePredictions: number;
  missedWindows: number;
  discoveredLate: number;
  openWindows: number;
  superiorityEstablished: false;
  statement: string;
}
