/** Offline questions. The authorized page-1 comparison lives in `max-time-experiment/`. */
export interface MaxTimeValidationCase {
  id: string;
  question: string;
  status: "UNVERIFIED";
  offlineProcedure: string;
}

export const MAX_TIME_VALIDATION_CASES: MaxTimeValidationCase[] = [
  {
    id: "every_statistic",
    question: "Does max_time change every returned player statistic?",
    status: "UNVERIFIED",
    offlineProcedure: "Compare one league-players page with and without max_time for the same season_id after an authorized call. Do not treat the documentation sentence as proof.",
  },
  {
    id: "player_eligibility",
    question: "Does max_time remove players who had not appeared by the cutoff?",
    status: "UNVERIFIED",
    offlineProcedure: "Pick a player whose first appearance is after the cutoff and compare the two responses.",
  },
  {
    id: "late_joiners",
    question: "Are players who join after the cutoff excluded?",
    status: "UNVERIFIED",
    offlineProcedure: "Use a known mid-season arrival and a cutoff before that arrival.",
  },
  {
    id: "later_matches",
    question: "Does max_time exclude matches played after the cutoff?",
    status: "UNVERIFIED",
    offlineProcedure: "Compare appearances_overall and last_match_timestamp with the fixtures after the cutoff.",
  },
  {
    id: "postponed_fixtures",
    question: "Does max_time handle a postponed fixture that was later played?",
    status: "UNVERIFIED",
    offlineProcedure: "Choose a postponed match and a cutoff between the original and rearranged kickoff.",
  },
  {
    id: "within_season_transfer",
    question: "Does max_time split statistics across club_team_id and club_team_2_id at the cutoff?",
    status: "UNVERIFIED",
    offlineProcedure: "Choose a loan or transfer inside the season and compare the club ids and minutes.",
  },
  {
    id: "cumulative_reconstruction",
    question: "Are cumulative statistics reconstructed as of max_time, or copied from the latest season total?",
    status: "UNVERIFIED",
    offlineProcedure: "Compare a historical max_time response with the current season-total response for an early cutoff.",
  },
  {
    id: "auxiliary_fields",
    question: "Do age, rank, and detailed rates also obey the cutoff?",
    status: "UNVERIFIED",
    offlineProcedure: "Compare detailed.* and age between the two responses.",
  },
  {
    id: "later_revision",
    question: "Does the provider later revise a historical max_time response?",
    status: "UNVERIFIED",
    offlineProcedure: "Repeat the same max_time request on a later day and compare the raw checksum. Do not overwrite the first observation.",
  },
];
