export interface CatalogFeature {
  id: string;
  side: "SQUAD" | "HOME" | "AWAY" | "DIFFERENCE";
  priority: "PRIMARY" | "SECONDARY" | "BLOCKED";
  formula: string;
  requiredSourceFields: string[];
  sourceStatus: "PRESENT_ON_RESEARCH_ROWS" | "MISSING";
  minimumEvidence: string[];
  missingValueHandling: string;
  zeroDenominatorHandling: string;
  historicalMembershipRequirement: string;
  snapshotFreshnessRequirement: string;
  dataLeakage: string[];
  redundancyWithTeamFeatures: string;
  retrospectiveResearchEligibility: "RETROSPECTIVE_AFTER_PUBLICATION_AND_MEMBERSHIP_EVIDENCE" | "BLOCKED_SOURCE_MISSING";
  prospectiveResearchEligibility: "ONLY_WHEN_PROSPECTIVE_RESEARCH_POLICY_PASSES" | "BLOCKED_SOURCE_MISSING";
  productionEligibility: "NOT_ELIGIBLE";
  activated: false;
  computed: false;
  describesRecentWorkload: false;
}

export interface FeatureCatalog {
  phase: "5.3B.2B";
  activated: false;
  computed: false;
  injuriesIncluded: false;
  availabilityIncluded: false;
  expectedLineupsIncluded: false;
  matchLevelStatisticsIncluded: false;
  features: CatalogFeature[];
  notIntroduced: string[];
}

const MEMBERSHIP =
  "Every player in the squad needs a dated membership that covers the prediction cutoff. A loan counts for the club named by that dated loan, not for both clubs. Season totals are not assigned to the club id printed on a reconstructed row. If any candidate has an unresolved club id, a suspected club change, or totals that may include another club, the feature is null. Those players are not dropped so the rest can form a partial squad.";

const FRESHNESS =
  "Use the latest snapshot in the same league-season whose requested cutoff is strictly before the prediction cutoff and whose age is within the configured freshness threshold. Do not use kickoff time, do not interpolate, and do not carry a snapshot into the next season.";

const MISSING =
  "A null source field makes the feature null. A stored zero stays zero and is included. Null is never replaced with zero.";

const NO_RATIO = "This feature is not a ratio. A zero numerator stays zero when the inputs are present.";

const RATIO_ZERO = "A null or zero denominator makes the feature null. The result is not zero and not infinite.";

const LEAKAGE = [
  "A reconstructed snapshot can contain totals that were published after the requested cutoff.",
  "A snapshot at or after the prediction cutoff is later information.",
  "Assigning a season total to the club id on the row treats an undated identifier as membership and can move another club's goals across a transfer.",
  "Cumulative minutes are the season total on the snapshot. They are not minutes from the last week and they are not workload.",
];

interface BaseFeature {
  id: string;
  priority: CatalogFeature["priority"];
  formula: string;
  requiredSourceFields: string[];
  sourceStatus: CatalogFeature["sourceStatus"];
  zeroDenominatorHandling: string;
  redundancyWithTeamFeatures: string;
}

const BASE: readonly BaseFeature[] = [
  {
    id: "squad_goal_concentration",
    priority: "PRIMARY",
    formula: "Sum of squared goal shares. For each verified member, share is goals divided by the squad goal sum. The feature is the sum of share squared.",
    requiredSourceFields: ["goals"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "No team feature is a concentration index. Average goals over the last 3, 5, or 10 matches describe the team rate, not how much of the season total belongs to one player. Same definition as the existing squad_goal_concentration proposal.",
  },
  {
    id: "squad_minutes_concentration",
    priority: "PRIMARY",
    formula: "Sum of squared minute shares. For each verified member, share is minutesPlayed divided by the squad minute sum.",
    requiredSourceFields: ["minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "No team feature measures how playing time is spread across players. Match counts are not minutes. Same definition as the existing squad_minutes_concentration proposal.",
  },
  {
    id: "top_scorer_goal_share",
    priority: "PRIMARY",
    formula: "Maximum goals among verified members, divided by the squad goal sum. Ties do not change the maximum.",
    requiredSourceFields: ["goals"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "The team model has no top-scorer share. It is the same ratio as the existing top_scorer_contribution proposal, so it is not a second signal.",
  },
  {
    id: "top3_scorers_goal_share",
    priority: "PRIMARY",
    formula: "Sum of the three largest goal totals, divided by the squad goal sum. Sort goals descending and provider player id ascending, then take the first three. When fewer than three verified members have non-null goals, use the members that exist and record that count beside the feature.",
    requiredSourceFields: ["goals", "providerPlayerId"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "No team feature isolates the leading scorers. It is related to top_scorer_goal_share and should be checked for redundancy before both are used together.",
  },
  {
    id: "squad_depth",
    priority: "PRIMARY",
    formula: "Count of verified members with minutesPlayed greater than or equal to 450. The threshold is five blocks of 90 minutes.",
    requiredSourceFields: ["minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: NO_RATIO,
    redundancyWithTeamFeatures: "Sample-count features count the club's previous matches. They do not count how many players have accumulated 450 minutes.",
  },
  {
    id: "squad_active_players",
    priority: "PRIMARY",
    formula: "Count of verified members with minutesPlayed strictly greater than zero.",
    requiredSourceFields: ["minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: NO_RATIO,
    redundancyWithTeamFeatures: "A team can have a full match history while few players are carrying the minutes. The match-count features do not show that.",
  },
  {
    id: "squad_goals_per90",
    priority: "SECONDARY",
    formula: "90 multiplied by the sum of goals, divided by the sum of minutesPlayed.",
    requiredSourceFields: ["goals", "minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "home_avg_goals_scored_last_5, home_avg_goals_scored_last_10, and the last-3 variant are match rolling means. This is a season total scaled by player minutes. The two can move together. Compare them before treating this as incremental.",
  },
  {
    id: "squad_assists_per90",
    priority: "SECONDARY",
    formula: "90 multiplied by the sum of assists, divided by the sum of minutesPlayed.",
    requiredSourceFields: ["assists", "minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "The team feature registry has no assist rate.",
  },
  {
    id: "squad_total_minutes",
    priority: "SECONDARY",
    formula: "Sum of minutesPlayed over verified members.",
    requiredSourceFields: ["minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: NO_RATIO,
    redundancyWithTeamFeatures: "Total minutes grow with the number of matches already played. home_sample_count_last_10 and the other sample counts are match counts, not player minutes. Do not describe this sum as recent workload.",
  },
  {
    id: "squad_average_appearances",
    priority: "SECONDARY",
    formula: "Arithmetic mean of appearances over verified members.",
    requiredSourceFields: ["appearances"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: "An empty verified squad makes the mean null. A mean of zero is allowed when every included appearance total is a stored zero.",
    redundancyWithTeamFeatures: "Team sample counts are matches the club played. Average appearances mix starters and unused squad members and are not that match count.",
  },
  {
    id: "squad_yellow_cards_per90",
    priority: "SECONDARY",
    formula: "90 multiplied by the sum of yellowCards, divided by the sum of minutesPlayed.",
    requiredSourceFields: ["yellowCards", "minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "The team registry has no card rate.",
  },
  {
    id: "squad_red_cards_per90",
    priority: "SECONDARY",
    formula: "90 multiplied by the sum of redCards, divided by the sum of minutesPlayed.",
    requiredSourceFields: ["redCards", "minutesPlayed"],
    sourceStatus: "PRESENT_ON_RESEARCH_ROWS",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "The team registry has no card rate.",
  },
  {
    id: "squad_average_age",
    priority: "BLOCKED",
    formula: "Arithmetic mean of age over verified members.",
    requiredSourceFields: ["age"],
    sourceStatus: "MISSING",
    zeroDenominatorHandling: "An empty squad makes the mean null.",
    redundancyWithTeamFeatures: "The team registry has no age feature. The source is still missing, so the feature is not available.",
  },
  {
    id: "squad_weighted_age",
    priority: "BLOCKED",
    formula: "Sum of age multiplied by minutesPlayed, divided by the sum of minutesPlayed.",
    requiredSourceFields: ["age", "minutesPlayed"],
    sourceStatus: "MISSING",
    zeroDenominatorHandling: RATIO_ZERO,
    redundancyWithTeamFeatures: "The team registry has no age feature. Age is not on the research row, and the research builder does not read Player.dateOfBirth.",
  },
];

export function buildFeatureCatalog(): FeatureCatalog {
  const features: CatalogFeature[] = [];
  for (const base of BASE) {
    features.push(expand(base, "SQUAD", base.id, base.formula));
    features.push(expand(base, "HOME", `home_${base.id}`, `Apply ${base.id} to the home team. ${base.formula}`));
    features.push(expand(base, "AWAY", `away_${base.id}`, `Apply ${base.id} to the away team. ${base.formula}`));
    features.push(
      expand(
        base,
        "DIFFERENCE",
        `${base.id}_difference`,
        `home_${base.id} minus away_${base.id}. The difference is null when either side is null.`,
      ),
    );
  }
  return {
    phase: "5.3B.2B",
    activated: false,
    computed: false,
    injuriesIncluded: false,
    availabilityIncluded: false,
    expectedLineupsIncluded: false,
    matchLevelStatisticsIncluded: false,
    features,
    notIntroduced: [
      "Injuries and suspensions are not features. PlayerAvailability has no imported rows in this phase.",
      "Expected and confirmed lineups are not features. includeMatchDetails is false and the stored match payloads do not supply them.",
      "Player-match minutes, goals, and cards are not features. Premier League 2022/2023 has no local player-match evidence to aggregate.",
      "No feature treats cumulative minutes as recent workload.",
    ],
  };
}

function expand(base: BaseFeature, side: CatalogFeature["side"], id: string, formula: string): CatalogFeature {
  const blocked = base.sourceStatus === "MISSING";
  return {
    id,
    side,
    priority: base.priority,
    formula,
    requiredSourceFields: base.requiredSourceFields,
    sourceStatus: base.sourceStatus,
    minimumEvidence: blocked
      ? ["The age field is not on the research player row. Do not impute it from a name or from a production date of birth in this phase."]
      : [
          "A snapshot selected strictly before the prediction cutoff.",
          "Dated membership covering that cutoff for every player who would enter the squad.",
          "Non-null source fields on those players. A stored zero is usable.",
        ],
    missingValueHandling: MISSING,
    zeroDenominatorHandling: side === "DIFFERENCE" ? "A null side makes the difference null. A zero difference is allowed when both sides are present and equal." : base.zeroDenominatorHandling,
    historicalMembershipRequirement: MEMBERSHIP,
    snapshotFreshnessRequirement: FRESHNESS,
    dataLeakage: LEAKAGE,
    redundancyWithTeamFeatures: base.redundancyWithTeamFeatures,
    retrospectiveResearchEligibility: blocked ? "BLOCKED_SOURCE_MISSING" : "RETROSPECTIVE_AFTER_PUBLICATION_AND_MEMBERSHIP_EVIDENCE",
    prospectiveResearchEligibility: blocked ? "BLOCKED_SOURCE_MISSING" : "ONLY_WHEN_PROSPECTIVE_RESEARCH_POLICY_PASSES",
    productionEligibility: "NOT_ELIGIBLE",
    activated: false,
    computed: false,
    describesRecentWorkload: false,
  };
}
