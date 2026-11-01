"""Phase 3.3 regression checks for unplayed matches, cup scores, and evaluation protocol."""

from datetime import date

import pandas as pd
import pytest

from football_analytics_ml.audit.coverage import classify_cup_match
from football_analytics_ml.data.schemas import MatchRecord
from football_analytics_ml.dataset.variants import CrossCompetitionConfig, build_dataset_variants
from football_analytics_ml.evaluation.availability import compare_availability_frames
from football_analytics_ml.evaluation.prediction_ledger import predictions_frame, recalculate_metrics
from football_analytics_ml.evaluation.protocol import (
    claims_pristine_holdout,
    development_mask,
    phase4_protocol,
)
from football_analytics_ml.features.point_in_time import label_blocker
from football_analytics_ml.features.registry import FEATURE_NAMES
from football_analytics_ml.features.selection import select_model_inputs, unusable_feature_columns
from football_analytics_ml.models.base import InvalidPredictionError
from synthetic import make_match, utc


def test_cancelled_placeholder_does_not_change_historical_features() -> None:
    played = [
        _league("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 3, 0),
        _league("m2", "2018-08-12T15:00:00Z", "Arsenal", "Chelsea", 1, 0),
    ]
    cancelled = _league("cancelled", "2018-08-05T15:00:00Z", "Arsenal", "Chelsea", 0, 0, status="CANCELLED")
    without = _variants(played)
    with_placeholder = _variants([*played, cancelled])
    assert label_blocker(cancelled) == "not_finished"
    assert with_placeholder.aligned
    _assert_feature_row_equal(without.full_context, with_placeholder.full_context, "m2")
    row = _row(with_placeholder.full_context, "m2")
    assert row["home_days_since_previous_match"] == 11
    assert row["home_matches_last_14_days"] == 1
    assert row["home_avg_goals_scored_last_5"] == 3
    assert row["home_matches_last_14_all_comp"] == 1


def test_unplayed_cup_is_not_a_completed_match_and_unknown_score_is_not_zero() -> None:
    league = [
        _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 2, 0),
        _league("l2", "2018-08-20T15:00:00Z", "Arsenal", "Everton", 1, 1),
    ]
    scheduled = _cup("scheduled", "2018-08-08T15:00:00Z", "Arsenal", "Porto", 0, 0, status="SCHEDULED", semantics="REGULATION")
    unknown = _cup("unknown", "2018-08-10T15:00:00Z", "Arsenal", "Ajax", None, None, status="FINISHED", semantics="UNKNOWN")
    only_league = _variants(league)
    with_cups = _variants([*league, scheduled, unknown])
    assert with_cups.aligned
    assert list(only_league.league_only["match_id"]) == list(with_cups.league_only["match_id"])
    base = _row(only_league.full_context, "l2")
    row = _row(with_cups.full_context, "l2")
    assert row["home_matches_last_14_all_comp"] == base["home_matches_last_14_all_comp"] + 1
    assert row["home_goals_last_5_all_comp"] == base["home_goals_last_5_all_comp"]
    assert pd.isna(row["home_cup_matches_last_14"]) or row["home_european_matches_last_14"] == 1
    assert row["home_played_european_before_cutoff"] == 1
    assert row["home_goals_last_5_all_comp"] != 1


def test_finished_zero_zero_still_counts_as_a_draw() -> None:
    matches = [
        _league("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 0, 0),
        _league("m2", "2018-08-12T15:00:00Z", "Arsenal", "Chelsea", 1, 0),
    ]
    row = _row(_variants(matches).league_only, "m2")
    assert row["home_form_last_5"] == 1
    assert row["home_matches_last_14_days"] == 1


def test_cross_competition_keeps_provider_team_ids() -> None:
    league = _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0)
    cup = _cup("c1", "2018-08-08T15:00:00Z", "Arsenal", "Porto", 2, 0)
    variants = _variants([league, cup, _league("l2", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 0, 1)])
    assert variants.aligned
    row = _row(variants.full_context, "l2")
    assert row["home_team_id"] == "Arsenal"
    assert row["away_team_id"] == "Everton"


def test_future_result_does_not_change_an_earlier_feature_row() -> None:
    early = _league("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0)
    first = _variants([early, _league("m2", "2018-08-20T15:00:00Z", "Arsenal", "Chelsea", 0, 0)])
    second = _variants([early, _league("m2", "2018-08-20T15:00:00Z", "Arsenal", "Chelsea", 5, 1)])
    _assert_feature_row_equal(first.full_context, second.full_context, "m1")
    assert _row(first.full_context, "m2")["match_result"] == "D"
    assert _row(second.full_context, "m2")["match_result"] == "H"


def test_availability_delay_changes_only_the_matches_inside_the_assumption() -> None:
    prior = _league("prior", "2018-08-10T10:00:00Z", "Arsenal", "Everton", 4, 0)
    target = _league("target", "2018-08-10T15:00:00Z", "Arsenal", "Chelsea", 1, 0)
    frames = {}
    for delay in (3.0, 12.0, 24.0):
        variants = build_dataset_variants(
            [prior, target],
            config=CrossCompetitionConfig(
                target_competition_ids=frozenset({"premier-league"}),
                cutoff_hours=0.0,
                result_availability_delay_hours=delay,
            ),
            generated_at=utc("2026-01-01T00:00:00Z"),
        )
        frames[delay] = variants.league_only
    assert pd.notna(_row(frames[3.0], "target")["home_avg_goals_scored_last_5"])
    assert pd.isna(_row(frames[12.0], "target")["home_avg_goals_scored_last_5"])
    assert pd.isna(_row(frames[24.0], "target")["home_avg_goals_scored_last_5"])
    comparison = compare_availability_frames(frames)
    assert comparison["used_for_model_selection"] is False
    assert "publication time" in comparison["assumption"]
    assert comparison["pairs"][0]["feature_cells_different"] > 0


def test_prediction_ledger_recalculates_metrics_and_rejects_invalid_rows() -> None:
    rows = [
        _prediction("m1", "H", 0.5, 0.3, 0.2),
        _prediction("m2", "D", 0.2, 0.6, 0.2, model="elo_baseline"),
    ]
    frame = predictions_frame(rows)
    metrics = recalculate_metrics(frame)
    assert metrics["historical_baseline:validation"]["matches"] == 1
    assert metrics["historical_baseline:validation"]["log_loss"] > 0
    with pytest.raises(ValueError, match="duplicate"):
        predictions_frame([*rows, _prediction("m1", "H", 0.5, 0.3, 0.2)])
    with pytest.raises(InvalidPredictionError):
        predictions_frame([_prediction("m3", "A", 0.8, 0.8, 0.2)])


def test_published_ppg_stays_in_the_dataset_and_out_of_model_inputs() -> None:
    frame = pd.DataFrame(
        {
            "home_published_overall_ppg": [None, None],
            "away_published_overall_ppg": [None, None],
            "elo_difference": [1.0, 2.0],
        }
    )
    original = list(frame.columns)
    assert unusable_feature_columns(frame, original) == [
        "home_published_overall_ppg",
        "away_published_overall_ppg",
    ]
    assert select_model_inputs(frame, original) == ["elo_difference"]
    assert list(frame.columns) == original
    assert "home_published_overall_ppg" in FEATURE_NAMES


def test_exposed_seasons_are_not_a_pristine_holdout_and_ongoing_season_is_separate() -> None:
    protocol = phase4_protocol()
    assert protocol.exposed_evaluation_seasons == ("2024/2025", "2025/2026")
    assert claims_pristine_holdout(protocol.exposed_evaluation_seasons, marked_pristine=True) is True
    assert claims_pristine_holdout(protocol.exposed_evaluation_seasons, marked_pristine=False) is False
    frame = pd.DataFrame({"season_name": ["2022/2023", "2023/2024", "2024/2025", "2025/2026", "2026/2027"]})
    kept = frame.loc[development_mask(frame, date(2026, 11, 1)), "season_name"].tolist()
    assert kept == ["2022/2023", "2023/2024"]


def test_cup_score_classes_do_not_treat_missing_goals_as_zero() -> None:
    assert classify_cup_match("SCHEDULED", "REGULATION", 0, 0) == "unplayed_fixture"
    assert classify_cup_match("CANCELLED", "REGULATION", 0, 0) == "unplayed_fixture"
    assert classify_cup_match("FINISHED", "UNKNOWN", None, None) == "completed_unknown_regulation_score"
    assert classify_cup_match("FINISHED", "AFTER_EXTRA_TIME", 1, 1) == "extra_time"
    assert classify_cup_match("FINISHED", "REGULATION", 0, 0) == "completed_regulation_score"
    assert classify_cup_match("FINISHED", None, None, None) == "completed_unknown_regulation_score"


def _league(match_id: str, kickoff: str, home: str, away: str, home_goals: int | None, away_goals: int | None, **kwargs) -> MatchRecord:
    status = kwargs.pop("status", "FINISHED")
    match = make_match(
        match_id,
        kickoff,
        home,
        away,
        home_goals,
        away_goals,
        status=status,
        competition_id="premier-league",
        competition_name="Premier League",
    )
    return _with_context(match, "DOMESTIC_LEAGUE", kwargs.pop("semantics", "REGULATION"))


def _cup(match_id: str, kickoff: str, home: str, away: str, home_goals: int | None, away_goals: int | None, **kwargs) -> MatchRecord:
    status = kwargs.pop("status", "FINISHED")
    semantics = kwargs.pop("semantics", "REGULATION")
    match = make_match(
        match_id,
        kickoff,
        home,
        away,
        home_goals,
        away_goals,
        status=status,
        competition_id="ucl",
        competition_name="Champions League",
    )
    return _with_context(match, "EUROPEAN_CUP", semantics)


def _with_context(match: MatchRecord, category: str, semantics: str | None) -> MatchRecord:
    return MatchRecord(
        **{
            **match.__dict__,
            "competition_category": category,
            "score_semantics": semantics,
        }
    )


def _variants(matches: list[MatchRecord]):
    return build_dataset_variants(
        matches,
        config=CrossCompetitionConfig(target_competition_ids=frozenset({"premier-league"}), cutoff_hours=24.0),
        generated_at=utc("2026-01-01T00:00:00Z"),
    )


def _row(frame: pd.DataFrame, match_id: str) -> pd.Series:
    rows = frame.loc[frame["match_id"].astype(str) == match_id]
    assert len(rows) == 1
    return rows.iloc[0]


def _assert_feature_row_equal(left: pd.DataFrame, right: pd.DataFrame, match_id: str) -> None:
    columns = [column for column in left.columns if column in FEATURE_NAMES or column.startswith("home_") or column.startswith("away_")]
    pd.testing.assert_series_equal(_row(left, match_id)[columns], _row(right, match_id)[columns], check_names=False)


def _prediction(match_id: str, result: str, home: float, draw: float, away: float, *, model: str = "historical_baseline") -> dict[str, object]:
    return {
        "match_id": match_id,
        "model_name": model,
        "model_version": "1.0.0",
        "dataset_version": "1.1.0",
        "prediction_cutoff": "2018-08-01T14:00:00+00:00",
        "evaluation_fold": "validation",
        "evaluation_run": "validation",
        "actual_result": result,
        "home_win_probability": home,
        "draw_probability": draw,
        "away_win_probability": away,
    }
