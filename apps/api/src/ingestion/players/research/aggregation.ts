export interface TeamAggregateProposal {
  id:
    | "team_player_goals_asof"
    | "team_player_assists_asof"
    | "team_player_minutes_asof"
    | "team_player_appearance_coverage"
    | "top_scorer_contribution"
    | "squad_minutes_concentration"
    | "squad_goal_concentration";
  requiredData: string[];
  formula: string;
  historicalCutoffRequirement: string;
  membershipEvidenceRequirement: string;
  missingValueHandling: string;
  dataLeakageRisks: string[];
  activated: false;
  computed: false;
}

export function teamAggregationDesign(): { activated: false; computed: false; features: TeamAggregateProposal[] } {
  const cutoff = "Use the latest reconstructed snapshot whose requestedCutoff is strictly before the match prediction cutoff. Do not select a snapshot because its fetchedAt is earlier. fetchedAt is the download time.";
  const membership = "Require a verified dated membership that covers the prediction cutoff. An observed club id, including a change from provider club id 0, is not sufficient. Do not use a future starting lineup.";
  const missing = "Leave the aggregate null when any required membership is unresolved, when no eligible snapshot exists, or when a required player statistic is null. Do not replace null with zero. A player with a true zero stays in a sum only after membership is verified.";
  return {
    activated: false,
    computed: false,
    features: [
      feature("team_player_goals_asof", "Sum of player goals on the selected snapshot for players with verified dated membership of the team at the cutoff.", cutoff, membership, missing),
      feature("team_player_assists_asof", "Sum of player assists on the selected snapshot for players with verified dated membership of the team at the cutoff.", cutoff, membership, missing),
      feature("team_player_minutes_asof", "Sum of player minutes on the selected snapshot for players with verified dated membership of the team at the cutoff.", cutoff, membership, missing),
      feature(
        "team_player_appearance_coverage",
        "Count of players with appearances greater than zero and verified dated membership, divided by the count of players with verified dated membership. The denominator is null when membership is unresolved, and the ratio is null rather than zero.",
        cutoff,
        membership,
        missing,
      ),
      feature(
        "top_scorer_contribution",
        "Maximum player goals among verified members, divided by the sum of their goals. Null when the goal sum is null or zero, because a zero sum is not evidence of a contribution share.",
        cutoff,
        membership,
        missing,
      ),
      feature(
        "squad_minutes_concentration",
        "Sum of the squared share of verified-member minutes. Null when total verified minutes are null or zero.",
        cutoff,
        membership,
        missing,
      ),
      feature(
        "squad_goal_concentration",
        "Sum of the squared share of verified-member goals. Null when total verified goals are null or zero.",
        cutoff,
        membership,
        missing,
      ),
    ],
  };
}

function feature(
  id: TeamAggregateProposal["id"],
  formula: string,
  historicalCutoffRequirement: string,
  membershipEvidenceRequirement: string,
  missingValueHandling: string,
): TeamAggregateProposal {
  return {
    id,
    requiredData: [
      "A research player snapshot at a requested cutoff.",
      "Player goals, assists, minutes, or appearances from that snapshot, with null preserved.",
      "Verified dated team membership covering the prediction cutoff.",
      "The match prediction cutoff, kept separate from kickoff, fetch time, and publication time.",
    ],
    formula,
    historicalCutoffRequirement,
    membershipEvidenceRequirement,
    missingValueHandling,
    dataLeakageRisks: [
      "A reconstructed snapshot can contain totals that were published after the cutoff.",
      "Selecting a snapshot with requestedCutoff at or after the prediction cutoff uses later information.",
      "Assigning every player to the club id on the row treats an undated identifier as historical membership.",
      "A later lineup or a future appearance list is not known before kickoff.",
    ],
    activated: false,
    computed: false,
  };
}
