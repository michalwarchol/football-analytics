from datetime import date

import pandas as pd
import pytest

from football_analytics_ml.dataset.splits import (
    infer_ongoing_season_names,
    reserve_recent_complete_seasons,
    walk_forward_season_splits,
)
from football_analytics_ml.features.registry import FEATURE_NAMES, FEATURE_SCHEMA_VERSION
from synthetic import build, make_match


def _two_seasons():
    return [
        make_match("m1", "2019-05-12T15:00:00Z", "A", "B", 3, 0, season_id="s1", season_name="2018/2019"),
        make_match("m2", "2019-08-10T15:00:00Z", "A", "C", 1, 1, season_id="s2", season_name="2019/2020"),
        make_match("m3", "2019-08-11T15:00:00Z", "D", "B", 0, 1, season_id="s2", season_name="2019/2020"),
    ]


def test_cross_season_elo_form_and_rest_keep_history_and_do_not_invent_a_promoted_team() -> None:
    dataset = build(_two_seasons(), cutoff_hours=0, result_availability_delay_hours=0, export_season_names=frozenset({"2019/2020"}))
    opening = dataset.frame.loc[dataset.frame["match_id"] == "m2"].iloc[0]
    promoted = dataset.frame.loc[dataset.frame["match_id"] == "m3"].iloc[0]
    assert opening["home_avg_goals_scored_last_5"] == pytest.approx(3)
    assert opening["home_form_last_5"] == pytest.approx(3)
    assert opening["home_elo"] > 1500
    assert opening["home_days_since_previous_match"] == pytest.approx(90)
    assert promoted["home_elo"] == pytest.approx(1500)
    assert pd.isna(promoted["home_form_last_5"])
    assert pd.isna(promoted["home_days_since_previous_match"])
    promoted_rows = dataset.quality["teams_without_prior_competition_history"]
    assert any(row["team_id"] == "D" for row in promoted_rows)


def test_competition_scope_does_not_import_another_competition_into_history() -> None:
    matches = [
        make_match("cup", "2019-05-01T15:00:00Z", "A", "B", 5, 0, competition_id="cup", competition_name="FA Cup", season_id="cup-s", season_name="2018/2019"),
        make_match("league", "2019-08-10T15:00:00Z", "A", "C", 1, 0, season_id="s2", season_name="2019/2020"),
    ]
    league_only = build(matches, cutoff_hours=0, result_availability_delay_hours=0, competition_scope=frozenset({"c1"}))
    row = league_only.frame.iloc[0]
    assert pd.isna(row["home_form_last_5"])
    assert row["home_elo"] == pytest.approx(1500)
    assert league_only.quality["exclusion_reasons"]["outside_competition_scope"] == 1
    both = build(
        matches,
        cutoff_hours=0,
        result_availability_delay_hours=0,
        competition_scope=frozenset({"c1", "cup"}),
    )
    combined = both.frame.loc[both.frame["match_id"] == "league"].iloc[0]
    assert combined["home_avg_goals_scored_last_5"] == pytest.approx(5)
    assert combined["competition_name"] == "Premier League"
    assert combined["season_name"] == "2019/2020"


def test_multi_season_dataset_is_deterministic_and_keeps_feature_schema() -> None:
    matches = _two_seasons()
    kwargs = {
        "cutoff_hours": 24,
        "result_availability_delay_hours": 3,
        "export_season_names": None,
    }
    first = build(matches, **kwargs)
    second = build(matches, **kwargs)
    assert FEATURE_SCHEMA_VERSION == "1.0.0"
    assert len(FEATURE_NAMES) == 66
    assert first.metadata["feature_schema_version"] == "1.0.0"
    assert first.metadata["dataset_version"] == "1.1.0"
    assert first.metadata["source_fingerprint"] == second.metadata["source_fingerprint"]
    pd.testing.assert_frame_equal(first.frame, second.frame)
    assert list(first.frame["season_name"].unique()) == ["2018/2019", "2019/2020"]
    labeled = build(
        matches,
        cutoff_hours=0,
        result_availability_delay_hours=0,
        export_season_names=frozenset({"2019/2020"}),
    )
    assert labeled.frame["season_name"].tolist() == ["2019/2020", "2019/2020"]
    assert labeled.quality["history_only_matches"] == 1


def test_recent_complete_seasons_are_held_out_and_the_ongoing_season_is_not_the_test() -> None:
    matches = []
    for index, season_name in enumerate(["2022/2023", "2023/2024", "2024/2025", "2025/2026", "2026/2027"]):
        kickoff = f"{2022 + index}-08-01T15:00:00Z"
        later = f"{2022 + index}-12-01T15:00:00Z"
        matches.append(make_match(f"a{index}", kickoff, "A", "B", 1, 0, season_id=f"s{index}", season_name=season_name))
        matches.append(make_match(f"b{index}", later, "B", "A", 0, 0, season_id=f"s{index}", season_name=season_name))
    frame = build(matches, cutoff_hours=0, result_availability_delay_hours=0).frame
    ongoing = infer_ongoing_season_names(frame["season_name"].astype(str).unique(), date(2026, 11, 1))
    assert ongoing == ["2026/2027"]
    split = reserve_recent_complete_seasons(
        frame,
        test_seasons=1,
        validation_seasons=1,
        ongoing_season_names=ongoing,
    )
    assert set(split.test["season_name"].astype(str)) == {"2025/2026"}
    assert set(split.validation["season_name"].astype(str)) == {"2024/2025"}
    assert "2026/2027" not in set(split.train["season_name"].astype(str)) | set(split.validation["season_name"].astype(str)) | set(split.test["season_name"].astype(str))
    assert split.train["kickoff_time"].max() <= split.validation["kickoff_time"].min()
    assert split.validation["kickoff_time"].max() <= split.test["kickoff_time"].min()
    identifiers = split.train["match_id"].tolist() + split.validation["match_id"].tolist() + split.test["match_id"].tolist()
    assert len(identifiers) == len(set(identifiers))
    walked = walk_forward_season_splits(
        frame,
        min_train_seasons=1,
        validation_seasons=1,
        test_seasons=1,
        ongoing_season_names=ongoing,
    )
    assert len(walked.folds) == 1
    assert "2026/2027" not in set(walked.folds[0].test["season_name"].astype(str))
    unfiltered = walk_forward_season_splits(frame, min_train_seasons=1, validation_seasons=1, test_seasons=1)
    assert len(unfiltered.folds) == 2
    evaluated = []
    for fold in unfiltered.folds:
        evaluated.extend(fold.validation["match_id"].tolist())
        evaluated.extend(fold.test["match_id"].tolist())
        assert fold.train["kickoff_time"].max() <= fold.validation["kickoff_time"].min()
        assert fold.validation["kickoff_time"].max() <= fold.test["kickoff_time"].min()
    assert len(evaluated) == len(set(evaluated))
    assert "2026/2027" in set(unfiltered.folds[-1].test["season_name"].astype(str))
