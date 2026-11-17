import { DEFAULT_DEPTH_MINUTES, FEATURE_PHASE, FEATURE_SCHEMA_VERSION, MATCH_FEATURE_NAMES, SQUAD_FEATURE_IDS } from "./constants.js";

export interface PlayerFeatureCatalog {
  phase: typeof FEATURE_PHASE;
  schemaVersion: typeof FEATURE_SCHEMA_VERSION;
  activatedForProduction: false;
  computedInProductionTraining: false;
  modelTrainingAuthorized: false;
  injuriesIncluded: false;
  availabilityIncluded: false;
  expectedLineupsIncluded: false;
  matchOutcomesIncluded: false;
  topScorerContributionComputed: false;
  depthMinutes: number;
  squadFeatures: Array<{ id: string; formula: string; nullWhen: string[] }>;
  matchFeatures: readonly string[];
  difference: "home minus away. The difference is null when either side is null.";
  policies: {
    STRICT_VERIFIED: string;
    EXPLORATORY_RECONSTRUCTED: string;
  };
  normalizedDepth: {
    id: "squad_depth_elapsed_fixture_share";
    includedInFeatureMatrix: false;
    formula: string;
    assumptions: string[];
  };
  notIntroduced: string[];
}

export function buildPlayerFeatureCatalog(depthMinutes = DEFAULT_DEPTH_MINUTES): PlayerFeatureCatalog {
  return {
    phase: FEATURE_PHASE,
    schemaVersion: FEATURE_SCHEMA_VERSION,
    activatedForProduction: false,
    computedInProductionTraining: false,
    modelTrainingAuthorized: false,
    injuriesIncluded: false,
    availabilityIncluded: false,
    expectedLineupsIncluded: false,
    matchOutcomesIncluded: false,
    topScorerContributionComputed: false,
    depthMinutes,
    squadFeatures: [
      {
        id: "squad_goal_concentration",
        formula: "Sum of squared goal shares. Share is player goals divided by the squad goal sum.",
        nullWhen: ["A goal is missing or negative.", "The squad goal sum is zero.", "Membership coverage is not accepted for the policy."],
      },
      {
        id: "squad_minutes_concentration",
        formula: "Sum of squared shares of cumulative season minutes. This is not recent workload.",
        nullWhen: ["Minutes are missing or negative.", "The squad minute sum is zero.", "Membership coverage is not accepted for the policy."],
      },
      {
        id: "top_scorer_goal_share",
        formula: "Maximum player goals divided by the squad goal sum. Ties do not change the maximum. This is the same ratio as the older top_scorer_contribution proposal and is not stored under that name.",
        nullWhen: ["The squad goal sum is zero or a goal is missing."],
      },
      {
        id: "top3_scorers_goal_share",
        formula: "Sum of goals of up to three highest-scoring players, divided by the squad goal sum. Order is goals descending, then provider player id ascending. Integer ids sort numerically.",
        nullWhen: ["The squad goal sum is zero or a goal is missing."],
      },
      {
        id: "squad_depth",
        formula: `Count of players with at least ${depthMinutes} cumulative season minutes. The threshold is configurable. A fixed minutes threshold depends strongly on the stage of the season.`,
        nullWhen: ["Minutes are missing or negative."],
      },
      {
        id: "squad_active_players",
        formula: "Count of players with minutesPlayed greater than zero. This is season participation, not an estimate of currently available players, and it is not a substitute for injuries or a lineup.",
        nullWhen: ["Minutes are missing or negative."],
      },
    ],
    matchFeatures: MATCH_FEATURE_NAMES,
    difference: "home minus away. The difference is null when either side is null.",
    policies: {
      STRICT_VERIFIED:
        "Uses the production snapshot rule, verified dated membership, and club-specific statistics. A reconstructed snapshot, a null publication time, or an unresolved membership makes the feature null. The production rule is not weakened.",
      EXPLORATORY_RECONSTRUCTED:
        "Diagnostic only. An observed provider club id can group players, and that id is not verified historical membership. Unresolved club ids are left out of every team. A player with evidence of more than one club is not assigned. Records are exploratoryOnly, not trainingEligible, and not productionEligible.",
    },
    normalizedDepth: {
      id: "squad_depth_elapsed_fixture_share",
      includedInFeatureMatrix: false,
      formula: "Players with minutesPlayed >= elapsedCompletedFixtures * 90 * 0.5, divided by players with minutesPlayed > 0.",
      assumptions: [
        "Elapsed completed fixtures are finished matches with an instant kickoff in the same competition and season, with kickoff strictly before the prediction cutoff.",
        "Each of those fixtures counts as 90 minutes. Extra time is not added.",
        "Half of that cumulative time is the depth threshold, so the bar grows as the season progresses.",
        "The denominator is players with positive minutes on the accepted squad.",
        "The value is null when the team has no completed fixture before the cutoff or nobody has played.",
        "The diagnostic is summarized in the quality report and is not a column in the initial feature matrix.",
      ],
    },
    notIntroduced: [
      "top_scorer_contribution is not computed. top_scorer_goal_share is the only name for that ratio.",
      "Injuries, availability, expected lineups, and player-match totals are not features.",
      "Match outcomes are not feature columns.",
      "Cumulative minutes are not described as recent workload.",
      "squad_active_players is not an availability or injury estimate.",
      ...SQUAD_FEATURE_IDS.map((feature) => `${feature} is not registered in the production feature list.`),
    ],
  };
}
