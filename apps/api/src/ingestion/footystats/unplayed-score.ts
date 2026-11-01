import type { InterpretedScore } from "./score-semantics.js";

/** A result may be stored only after the match has started or finished. */
export const PLAYED_MATCH_STATUSES = new Set(["FINISHED", "LIVE"]);

const UNPLAYED_PROVIDER_STATUSES = new Set([
  "canceled",
  "cancelled",
  "incomplete",
  "suspended",
  "postponed",
  "abandoned",
  "scheduled",
  "notstarted",
]);

export function isPlayedStatus(status: string): boolean {
  return PLAYED_MATCH_STATUSES.has(status);
}

/**
 * Drop provider goal totals on a match that was not played.
 * The raw payload stays in `RawProviderRecord`. Regulation columns stay null.
 */
export function scoreForStatus(status: string, score: InterpretedScore): InterpretedScore {
  if (isPlayedStatus(status)) {
    return score;
  }
  return {
    ...score,
    homeGoals: null,
    awayGoals: null,
    reportedHomeGoals: null,
    reportedAwayGoals: null,
    scoreSemantics: "UNKNOWN",
    extraTimeMinutes: null,
    homeGoalsAfterExtraTime: null,
    awayGoalsAfterExtraTime: null,
    penaltyHomeGoals: null,
    penaltyAwayGoals: null,
  };
}

export interface PlaceholderScoreEvidence {
  status: string;
  homeGoals: number | null;
  awayGoals: number | null;
  providerStatus: unknown;
  homeGoalCount: unknown;
  awayGoalCount: unknown;
  homeGoalMinutes: unknown;
  awayGoalMinutes: unknown;
  homeShots: unknown;
  awayShots: unknown;
  explicitHomeFt: unknown;
  explicitAwayFt: unknown;
}

/**
 * True only when the stored 0-0 agrees with an unplayed provider payload.
 * A finished 0-0, or any non-zero score, is not a placeholder.
 */
export function isProviderPlaceholderScore(evidence: PlaceholderScoreEvidence): boolean {
  if (isPlayedStatus(evidence.status)) {
    return false;
  }
  if (evidence.homeGoals !== 0 || evidence.awayGoals !== 0) {
    return false;
  }
  const providerStatus = normalizeProviderStatus(evidence.providerStatus);
  if (!UNPLAYED_PROVIDER_STATUSES.has(providerStatus)) {
    return false;
  }
  if (!isZeroCount(evidence.homeGoalCount) || !isZeroCount(evidence.awayGoalCount)) {
    return false;
  }
  if (!isEmptyMinuteList(evidence.homeGoalMinutes) || !isEmptyMinuteList(evidence.awayGoalMinutes)) {
    return false;
  }
  if (!isMissingCount(evidence.homeShots) || !isMissingCount(evidence.awayShots)) {
    return false;
  }
  if (hasExplicitFullTime(evidence.explicitHomeFt) || hasExplicitFullTime(evidence.explicitAwayFt)) {
    return false;
  }
  return true;
}

export function isMissingCount(value: unknown): boolean {
  return value === null || value === undefined || value === "" || value === -1 || value === "-1";
}

function normalizeProviderStatus(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim().toLowerCase().replaceAll(/[\s_-]/g, "");
}

function isZeroCount(value: unknown): boolean {
  return value === 0 || value === "0";
}

function isEmptyMinuteList(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  return Array.isArray(value) && value.length === 0;
}

function hasExplicitFullTime(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}
