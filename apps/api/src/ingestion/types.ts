import type { CompetitionCategory, CompetitionType } from "@football-analytics/shared";
import type { ScoreSemantics } from "./footystats/score-semantics.js";

export interface ValidationIssue {
  code:
    | "duplicate_match"
    | "invalid_kickoff"
    | "missing_team"
    | "invalid_result"
    | "invalid_odds"
    | "missing_field"
    | "inconsistent_identifier"
    | "invalid_statistic"
    | "invalid_record"
    | "snapshot_conflict";
  message: string;
  externalId?: string;
  field?: string;
}

export interface CompetitionRef {
  externalId: string;
  name: string;
  country: string;
  type: CompetitionType;
  category?: CompetitionCategory | null;
}

export interface SeasonRef {
  externalId: string;
  name: string;
  startDate?: string | null;
  endDate?: string | null;
}

export interface NormalizedTeam {
  externalId: string;
  name: string;
  shortName: string | null;
  country: string | null;
  foundedYear: number | null;
}

export interface NormalizedStatistic {
  teamExternalId: string;
  possession: number | null;
  shots: number | null;
  shotsOnTarget: number | null;
  corners: number | null;
  fouls: number | null;
  yellowCards: number | null;
  redCards: number | null;
  xG: number | null;
  xGA: number | null;
  additionalMetrics: Record<string, number> | null;
}

export type MarketPeriod = "FULL_TIME" | "FIRST_HALF" | "SECOND_HALF" | "EXTRA_TIME" | "UNKNOWN";

export type HistoricalAvailability = "PUBLISHED" | "UNKNOWN" | "RECONSTRUCTED";

export type RawRecordCategory =
  | "COMPETITION"
  | "SEASON"
  | "TEAM"
  | "PLAYER"
  | "MATCH"
  | "STATISTICS"
  | "ODDS"
  | "AVAILABILITY"
  | "OTHER";

export interface NormalizedOdds {
  bookmaker: string;
  market: string;
  period: MarketPeriod;
  line: number | null;
  providerMarketId: string | null;
  selection: string;
  decimalOdds: number;
  capturedAt: string | null;
  timingKnown: boolean;
}

export interface NormalizedSnapshot {
  teamExternalId: string;
  asOf: string;
  periodStart: string | null;
  periodEnd: string | null;
  publishedAt: string | null;
  fetchedAt: string | null;
  availability: HistoricalAvailability;
  statistics: Record<string, number | string | null>;
}

export interface NormalizedRawRecord {
  category: RawRecordCategory;
  externalId: string;
  payload: unknown;
  fetchedAt: string;
  sourceUpdatedAt: string | null;
  checksum: string;
}

export interface NormalizedMatch {
  externalId: string;
  homeTeamExternalId: string;
  awayTeamExternalId: string;
  kickoffTime: string;
  kickoffPrecision: "INSTANT" | "DATE_ONLY" | "CLOCK_WITHOUT_ZONE";
  status: "SCHEDULED" | "LIVE" | "FINISHED" | "POSTPONED" | "CANCELLED" | "ABANDONED" | "UNKNOWN";
  homeGoals: number | null;
  awayGoals: number | null;
  venue: string | null;
  round: string | null;
  fixtureKey?: string;
  scoreSemantics?: ScoreSemantics | null;
  reportedHomeGoals?: number | null;
  reportedAwayGoals?: number | null;
  extraTimeMinutes?: number | null;
  homeGoalsAfterExtraTime?: number | null;
  awayGoalsAfterExtraTime?: number | null;
  penaltyHomeGoals?: number | null;
  penaltyAwayGoals?: number | null;
  neutralVenue?: boolean | null;
  noHomeAway?: boolean | null;
  stage?: string | null;
  leg?: number | null;
  statistics: NormalizedStatistic[];
  odds: NormalizedOdds[];
  snapshots: NormalizedSnapshot[];
  raw: NormalizedRawRecord;
}

export interface NormalizedDataset {
  source: {
    identifier: string;
    name: string;
    description?: string;
  };
  competition: CompetitionRef;
  season: SeasonRef;
  teams: NormalizedTeam[];
  matches: NormalizedMatch[];
  issues: ValidationIssue[];
  rejectedRecords: number;
}

export interface IngestionResult {
  runId: string;
  status: "SUCCEEDED" | "FAILED" | "PARTIAL";
  processedRecords: number;
  insertedRecords: number;
  updatedRecords: number;
  skippedRecords: number;
  failedRecords: number;
  issues: ValidationIssue[];
}

export interface IngestionLogger {
  info(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

export const jsonLogger: IngestionLogger = {
  info(message, extra) {
    console.log(JSON.stringify({ level: "info", time: new Date().toISOString(), message, ...extra }));
  },
  error(message, extra) {
    console.error(
      JSON.stringify({ level: "error", time: new Date().toISOString(), message, ...extra }),
    );
  },
};
