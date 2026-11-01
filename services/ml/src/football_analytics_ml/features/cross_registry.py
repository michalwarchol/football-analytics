"""Versioned cross-competition features.

League-only names in ``features.registry`` stay league-only. These names are a
separate set, ``cross_competition_v1``.
"""

CROSS_COMPETITION_FEATURE_SET = "cross_competition_v1"

SCHEDULE_FEATURE_NAMES: tuple[str, ...] = (
    "home_rest_days_all_comp",
    "away_rest_days_all_comp",
    "rest_days_difference_all_comp",
    "home_matches_last_7_all_comp",
    "away_matches_last_7_all_comp",
    "matches_last_7_difference_all_comp",
    "home_matches_last_14_all_comp",
    "away_matches_last_14_all_comp",
    "matches_last_14_difference_all_comp",
    "home_matches_last_30_all_comp",
    "away_matches_last_30_all_comp",
    "home_cup_matches_last_14",
    "away_cup_matches_last_14",
    "home_european_matches_last_14",
    "away_european_matches_last_14",
    "home_domestic_cup_matches_last_14",
    "away_domestic_cup_matches_last_14",
    "home_days_since_last_european_match",
    "away_days_since_last_european_match",
    "home_days_since_last_cup_match",
    "away_days_since_last_cup_match",
    "home_away_matches_last_14_all_comp",
    "away_away_matches_last_14_all_comp",
    "home_matches_last_10_days_all_comp",
    "away_matches_last_10_days_all_comp",
    "home_short_rest_matches_last_10",
    "away_short_rest_matches_last_10",
    "short_rest_difference_all_comp",
    "home_schedule_sample_count",
    "away_schedule_sample_count",
    "home_played_european_before_cutoff",
    "away_played_european_before_cutoff",
    "home_played_domestic_cup_before_cutoff",
    "away_played_domestic_cup_before_cutoff",
)

PERFORMANCE_FEATURE_NAMES: tuple[str, ...] = (
    "home_goals_last_5_all_comp",
    "away_goals_last_5_all_comp",
    "home_goals_conceded_last_5_all_comp",
    "away_goals_conceded_last_5_all_comp",
    "home_xg_last_5_all_comp",
    "away_xg_last_5_all_comp",
    "home_xga_last_5_all_comp",
    "away_xga_last_5_all_comp",
    "home_form_last_5_all_comp",
    "away_form_last_5_all_comp",
    "home_form_last_10_all_comp",
    "away_form_last_10_all_comp",
    "home_recent_cup_win_rate",
    "away_recent_cup_win_rate",
    "home_regulation_sample_count_last_5_all_comp",
    "away_regulation_sample_count_last_5_all_comp",
    "home_xg_sample_count_last_5_all_comp",
    "away_xg_sample_count_last_5_all_comp",
    "home_cup_result_sample_count",
    "away_cup_result_sample_count",
)

CROSS_ELO_FEATURE_NAMES: tuple[str, ...] = (
    "home_elo_all_comp",
    "away_elo_all_comp",
    "elo_difference_all_comp",
    "home_elo_all_comp_is_prior",
    "away_elo_all_comp_is_prior",
)

VARIANT_B_FEATURES: tuple[str, ...] = SCHEDULE_FEATURE_NAMES
VARIANT_C_FEATURES: tuple[str, ...] = SCHEDULE_FEATURE_NAMES + PERFORMANCE_FEATURE_NAMES + CROSS_ELO_FEATURE_NAMES
