"""Structural checks on a built training frame.

These checks do not prove the absence of leakage by themselves. The synthetic
tests rebuild datasets after mutating future results. This module checks
invariants that a leaked or unsorted frame would usually break.
"""

import math
from dataclasses import dataclass

import pandas as pd

from football_analytics_ml.dataset.validation import pre_match_feature_columns
from football_analytics_ml.features.registry import FEATURE_NAMES, IDENTIFIER_COLUMNS, TARGET_COLUMNS


@dataclass(frozen=True)
class TemporalCheck:
    name: str
    passed: bool
    detail: str

    def to_dict(self) -> dict[str, str | bool]:
        return {"name": self.name, "passed": self.passed, "detail": self.detail}


def validate_training_frame(frame: pd.DataFrame, *, cutoff_hours: float) -> list[TemporalCheck]:
    checks: list[TemporalCheck] = []

    def add(name: str, passed: bool, detail: str) -> None:
        checks.append(TemporalCheck(name, passed, detail))

    required = [*IDENTIFIER_COLUMNS, *FEATURE_NAMES, *TARGET_COLUMNS]
    missing = [column for column in required if column not in frame.columns]
    add("schema_columns", not missing, "missing columns: " + ", ".join(missing) if missing else "all columns present")
    if missing:
        return checks

    leaked = pre_match_feature_columns(list(FEATURE_NAMES))
    add("targets_are_not_features", not leaked, "feature names overlap post-match columns" if leaked else "feature names are separate from targets")

    duplicate = bool(frame["match_id"].duplicated().any()) if len(frame) else False
    add("unique_match_id", not duplicate, "duplicate match_id" if duplicate else "match ids are unique")

    same_team = bool((frame["home_team_id"] == frame["away_team_id"]).any()) if len(frame) else False
    add("distinct_teams", not same_team, "a row lists the same team twice" if same_team else "home and away teams differ")

    if len(frame) == 0:
        add("empty_frame", True, "no labeled rows; exclusion reasons are in the quality report")
        return checks

    kickoff = pd.to_datetime(frame["kickoff_time"], utc=True)
    cutoff = pd.to_datetime(frame["prediction_cutoff"], utc=True)
    add(
        "cutoff_not_after_kickoff",
        bool((cutoff <= kickoff).all()),
        "prediction_cutoff is at or before kickoff",
    )
    expected_cutoff = kickoff - pd.to_timedelta(cutoff_hours, unit="h")
    cutoff_delta = (cutoff - expected_cutoff).abs()
    add(
        "cutoff_matches_configuration",
        bool((cutoff_delta <= pd.Timedelta(seconds=1)).all()),
        f"prediction_cutoff equals kickoff minus {cutoff_hours} hours",
    )

    ordered = frame.assign(_kickoff=kickoff).sort_values(["_kickoff", "match_id"], kind="mergesort")
    add(
        "chronological_order",
        ordered["match_id"].tolist() == frame["match_id"].tolist(),
        "rows are sorted by kickoff_time, then match_id",
    )

    add("result_labels", _results_match(frame), "match_result agrees with the final score")
    add("elo_difference", _close_series(frame["elo_difference"], frame["home_elo"] - frame["away_elo"]), "elo_difference equals home_elo - away_elo")
    add("elo_is_finite", bool(frame["home_elo"].map(_finite).all() and frame["away_elo"].map(_finite).all()), "Elo ratings are finite")
    add("window_sample_nesting", _samples_nested(frame), "last-3, last-5, and last-10 sample counts are nested and within their windows")
    add("empty_windows_are_null", _empty_windows_are_null(frame), "rates are null when the sample count is zero")
    add("complete_statistic_windows", _complete_statistic_windows(frame), "partial shot or xG windows stay null")
    add("outcome_rates", _outcome_rates(frame), "win, draw, and loss percentages sum to 1 when the sample is positive")
    add("goal_difference_identity", _goal_difference(frame), "goal difference equals goals scored minus goals conceded")
    add("schedule_missingness", _schedule_missingness(frame), "schedule features are null only when the team has no prior match")
    add("venue_missingness", _venue_missingness(frame), "venue rates are null when the venue sample is zero")
    add("percentages_in_range", _percentages_in_range(frame), "percentages are between 0 and 1")
    return checks


def temporal_validation_passed(checks: list[TemporalCheck]) -> bool:
    return all(check.passed for check in checks)


def _results_match(frame: pd.DataFrame) -> bool:
    expected = [
        "H" if home > away else "A" if home < away else "D"
        for home, away in zip(frame["home_goals"].tolist(), frame["away_goals"].tolist(), strict=True)
    ]
    return frame["match_result"].astype(str).tolist() == expected


def _close_series(left: pd.Series, right: pd.Series) -> bool:
    difference = (left - right).abs()
    return bool(difference.le(1e-9).all())


def _finite(value: object) -> bool:
    try:
        return math.isfinite(float(value))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False


def _samples_nested(frame: pd.DataFrame) -> bool:
    for side in ("home", "away"):
        last_3 = frame[f"{side}_sample_count_last_3"]
        last_5 = frame[f"{side}_sample_count_last_5"]
        last_10 = frame[f"{side}_sample_count_last_10"]
        if last_3.gt(3).any() or last_5.gt(5).any() or last_10.gt(10).any():
            return False
        if last_3.gt(last_5).any() or last_5.gt(last_10).any():
            return False
        if frame[f"{side}_shots_sample_count_last_5"].gt(last_5).any():
            return False
        if frame[f"{side}_xg_sample_count_last_5"].gt(last_5).any():
            return False
    return True


def _empty_windows_are_null(frame: pd.DataFrame) -> bool:
    blocked: tuple[tuple[str, tuple[str, ...]], ...] = (
        (
            "home_sample_count_last_5",
            (
                "home_avg_goals_scored_last_5",
                "home_avg_goals_conceded_last_5",
                "home_avg_points_last_5",
                "home_goal_difference_last_5",
                "home_win_pct_last_5",
                "home_draw_pct_last_5",
                "home_loss_pct_last_5",
                "home_form_last_5",
            ),
        ),
        (
            "away_sample_count_last_5",
            (
                "away_avg_goals_scored_last_5",
                "away_avg_goals_conceded_last_5",
                "away_avg_points_last_5",
                "away_goal_difference_last_5",
                "away_win_pct_last_5",
                "away_draw_pct_last_5",
                "away_loss_pct_last_5",
                "away_form_last_5",
            ),
        ),
        ("home_sample_count_last_10", ("home_avg_goals_scored_last_10", "home_form_last_10")),
        ("away_sample_count_last_10", ("away_avg_goals_scored_last_10", "away_form_last_10")),
        ("home_sample_count_last_3", ("home_avg_goals_scored_last_3",)),
        ("away_sample_count_last_3", ("away_avg_goals_scored_last_3",)),
    )
    for sample_column, value_columns in blocked:
        zero = frame[sample_column].eq(0)
        positive = frame[sample_column].gt(0)
        for column in value_columns:
            if frame.loc[zero, column].notna().any():
                return False
            if frame.loc[positive, column].isna().any():
                return False
    return True


def _complete_statistic_windows(frame: pd.DataFrame) -> bool:
    pairs = (
        ("home_shots_sample_count_last_5", "home_sample_count_last_5", "home_avg_shots_last_5"),
        ("away_shots_sample_count_last_5", "away_sample_count_last_5", "away_avg_shots_last_5"),
        ("home_xg_sample_count_last_5", "home_sample_count_last_5", "home_avg_xg_last_5"),
        ("away_xg_sample_count_last_5", "away_sample_count_last_5", "away_avg_xg_last_5"),
    )
    for present_column, sample_column, average_column in pairs:
        partial = frame[present_column].lt(frame[sample_column])
        complete = frame[present_column].eq(frame[sample_column]) & frame[sample_column].gt(0)
        if frame.loc[partial, average_column].notna().any():
            return False
        if frame.loc[complete, average_column].isna().any():
            return False
    return True


def _outcome_rates(frame: pd.DataFrame) -> bool:
    for side in ("home", "away"):
        positive = frame[f"{side}_sample_count_last_5"].gt(0)
        if not positive.any():
            continue
        total = (
            frame.loc[positive, f"{side}_win_pct_last_5"]
            + frame.loc[positive, f"{side}_draw_pct_last_5"]
            + frame.loc[positive, f"{side}_loss_pct_last_5"]
        )
        if not total.sub(1).abs().le(1e-9).all():
            return False
    return True


def _goal_difference(frame: pd.DataFrame) -> bool:
    for side in ("home", "away"):
        positive = frame[f"{side}_sample_count_last_5"].gt(0)
        if not positive.any():
            continue
        expected = frame.loc[positive, f"{side}_avg_goals_scored_last_5"] - frame.loc[positive, f"{side}_avg_goals_conceded_last_5"]
        if not expected.sub(frame.loc[positive, f"{side}_goal_difference_last_5"]).abs().le(1e-9).all():
            return False
    return True


def _schedule_missingness(frame: pd.DataFrame) -> bool:
    for side in ("home", "away"):
        zero = frame[f"{side}_sample_count_last_5"].eq(0)
        positive = frame[f"{side}_sample_count_last_5"].gt(0)
        nullable = (
            f"{side}_days_since_previous_match",
            f"{side}_matches_last_7_days",
            f"{side}_matches_last_14_days",
            f"{side}_matches_last_30_days",
        )
        for column in nullable:
            if frame.loc[zero, column].notna().any() or frame.loc[positive, column].isna().any():
                return False
        if frame.loc[positive, f"{side}_days_since_previous_match"].le(0).any():
            return False
    either_days_missing = frame["home_days_since_previous_match"].isna() | frame["away_days_since_previous_match"].isna()
    if frame.loc[either_days_missing, "rest_days_difference"].notna().any():
        return False
    both_known = frame["home_days_since_previous_match"].notna() & frame["away_days_since_previous_match"].notna()
    expected_rest = frame.loc[both_known, "home_days_since_previous_match"] - frame.loc[both_known, "away_days_since_previous_match"]
    if not expected_rest.sub(frame.loc[both_known, "rest_days_difference"]).abs().le(1e-9).all():
        return False
    both_counts = frame["home_matches_last_7_days"].notna() & frame["away_matches_last_7_days"].notna()
    expected_matches = frame.loc[both_counts, "home_matches_last_7_days"] - frame.loc[both_counts, "away_matches_last_7_days"]
    return bool(expected_matches.eq(frame.loc[both_counts, "matches_last_7_days_difference"]).all())


def _venue_missingness(frame: pd.DataFrame) -> bool:
    checks = (
        ("home_home_sample_count", "home_team_home_win_pct", "home_team_home_avg_goals_scored"),
        ("away_away_sample_count", "away_team_away_win_pct", "away_team_away_avg_goals_scored"),
    )
    for sample_column, rate_column, goals_column in checks:
        zero = frame[sample_column].eq(0)
        positive = frame[sample_column].gt(0)
        if frame.loc[zero, rate_column].notna().any() or frame.loc[zero, goals_column].notna().any():
            return False
        if frame.loc[positive, rate_column].isna().any() or frame.loc[positive, goals_column].isna().any():
            return False
    return True


def _percentages_in_range(frame: pd.DataFrame) -> bool:
    columns = [
        column
        for column in ("home_win_pct_last_5", "away_win_pct_last_5", "home_team_home_win_pct", "away_team_away_win_pct")
    ]
    for column in columns:
        present = frame[column].dropna()
        if present.empty:
            continue
        if present.lt(0).any() or present.gt(1).any():
            return False
    return True
