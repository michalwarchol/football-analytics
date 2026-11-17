/** Offline research features. They are not registered for production training or prediction. */
export const FEATURE_PHASE = "5.3B.2C";
export const FEATURE_SCHEMA_VERSION = "player-features-1";
export const FEATURE_BUILDER_VERSION = "5.3b.2c";

export const SQUAD_FEATURE_IDS = [
  "squad_goal_concentration",
  "squad_minutes_concentration",
  "top_scorer_goal_share",
  "top3_scorers_goal_share",
  "squad_depth",
  "squad_active_players",
] as const;

export type SquadFeatureId = (typeof SQUAD_FEATURE_IDS)[number];

export const MATCH_SIDES = ["home", "away", "diff"] as const;
export type MatchSide = (typeof MATCH_SIDES)[number];

export const DEFAULT_DEPTH_MINUTES = 450;
export const DEFAULT_CUTOFF_HOURS = 24;

/** Freshness experiment. Null is the unlimited-age diagnostic view stored in the matrix. */
export const FRESHNESS_THRESHOLDS_DAYS = [7, 14, 30, 60, null] as const;

export const HOLDOUT_SEASONS_EXCLUDED_FROM_CORRELATION = ["2024/2025", "2025/2026"] as const;

export const PROPOSED_PILOT = {
  id: "B",
  name: "Premier League 2021/2022–2023/2024",
  fixtures: 1140,
  snapshots: 137,
  successfulRequests: 548,
  maximumHttpAttempts: 1096,
  authorized: false as const,
};

export function matchFeatureName(side: MatchSide, feature: SquadFeatureId): string {
  return `${side}_${feature}`;
}

export const MATCH_FEATURE_NAMES: readonly string[] = MATCH_SIDES.flatMap((side) => SQUAD_FEATURE_IDS.map((feature) => matchFeatureName(side, feature)));
