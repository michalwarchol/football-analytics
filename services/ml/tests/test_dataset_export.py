from datetime import datetime, timezone

import pandas as pd
import pytest

from football_analytics_ml.dataset.export import export_training_dataset
from football_analytics_ml.dataset.splits import fit_rows, split_by_dates, split_by_seasons, walk_forward_splits
from football_analytics_ml.features.registry import FEATURE_NAMES, IDENTIFIER_COLUMNS, TARGET_COLUMNS
from synthetic import build, make_match, utc


def _frame():
    matches = [
        make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 1, 0, season_id="s1", season_name="2018/2019"),
        make_match("m2", "2018-12-01T15:00:00Z", "A", "C", 2, 2, season_id="s1", season_name="2018/2019"),
        make_match("m3", "2019-08-01T15:00:00Z", "A", "B", 0, 1, season_id="s2", season_name="2019/2020"),
        make_match("m4", "2019-12-01T15:00:00Z", "C", "A", 1, 1, season_id="s2", season_name="2019/2020"),
        make_match("m5", "2020-08-01T15:00:00Z", "B", "C", 3, 0, season_id="s3", season_name="2020/2021"),
        make_match("m6", "2020-12-01T15:00:00Z", "A", "B", 2, 0, season_id="s3", season_name="2020/2021"),
    ]
    return build(matches, export_season_names=None).frame


def test_date_split_is_chronological_and_disjoint() -> None:
    frame = _frame()
    split = split_by_dates(
        frame,
        train_end=utc("2019-01-01T00:00:00Z"),
        validation_end=utc("2020-01-01T00:00:00Z"),
    )
    assert split.train["match_id"].tolist() == ["m1", "m2"]
    assert split.validation["match_id"].tolist() == ["m3", "m4"]
    assert split.test["match_id"].tolist() == ["m5", "m6"]
    assert len(fit_rows(split)) == 2
    with pytest.raises(ValueError):
        split_by_dates(frame, train_end=utc("2021-01-01T00:00:00Z"), validation_end=utc("2019-01-01T00:00:00Z"))


def test_season_split_rejects_overlap_and_reverse_time() -> None:
    frame = _frame()
    split = split_by_seasons(frame, train_seasons=["s1"], validation_seasons=["s2"], test_seasons=["s3"])
    assert split.train["match_id"].tolist() == ["m1", "m2"]
    assert split.warning is not None
    assert "Fewer than 100" in split.warning
    with pytest.raises(ValueError, match="more than one subset"):
        split_by_seasons(frame, train_seasons=["s1", "s2"], validation_seasons=["s2"], test_seasons=["s3"])
    with pytest.raises(ValueError, match="not chronological"):
        split_by_seasons(frame, train_seasons=["s2"], validation_seasons=["s1"], test_seasons=["s3"])
    with pytest.raises(ValueError, match="not assigned"):
        split_by_seasons(frame, train_seasons=["s1"], validation_seasons=["s2"], test_seasons=[])


def test_walk_forward_evaluation_windows_do_not_overlap() -> None:
    frame = _frame()
    walked = walk_forward_splits(frame, min_train_matches=2, validation_matches=1, test_matches=1)
    assert len(walked.folds) == 2
    evaluated: list[str] = []
    for fold in walked.folds:
        fold_ids = fold.train["match_id"].tolist() + fold.validation["match_id"].tolist() + fold.test["match_id"].tolist()
        assert len(fold_ids) == len(set(fold_ids))
        assert fold.train["kickoff_time"].max() <= fold.validation["kickoff_time"].min()
        assert fold.validation["kickoff_time"].max() <= fold.test["kickoff_time"].min()
        evaluated.extend(fold.validation["match_id"].tolist())
        evaluated.extend(fold.test["match_id"].tolist())
    assert len(evaluated) == len(set(evaluated))
    assert set(walked.folds[0].test["match_id"]).issubset(set(walked.folds[1].train["match_id"]))


def test_single_season_split_emits_a_warning() -> None:
    frame = build(
        [
            make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 1, 0),
            make_match("m2", "2018-08-10T15:00:00Z", "A", "C", 0, 0),
        ]
    ).frame
    split = split_by_dates(frame, train_end=utc("2018-08-05T00:00:00Z"), validation_end=utc("2018-08-20T00:00:00Z"))
    assert split.warning is not None
    assert "not sufficient evidence" in split.warning


def test_export_round_trip_preserves_nulls_and_column_roles(tmp_path) -> None:
    dataset = build(
        [
            make_match("m2", "2018-08-20T15:00:00Z", "B", "A", 0, 1),
            make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 2, 0),
        ]
    )
    paths = export_training_dataset(dataset.frame, dataset.metadata, dataset.quality, tmp_path)
    loaded = pd.read_parquet(paths.parquet_path)
    assert loaded["match_id"].tolist() == ["m1", "m2"]
    assert list(loaded.columns) == [*IDENTIFIER_COLUMNS, *FEATURE_NAMES, *TARGET_COLUMNS]
    assert pd.isna(loaded.loc[loaded["match_id"] == "m1", "home_avg_goals_scored_last_5"]).all()
    assert int(loaded.loc[loaded["match_id"] == "m1", "home_goals"].item()) == 2
    assert loaded.loc[loaded["match_id"] == "m1", "match_result"].item() == "H"
    metadata = paths.metadata_path.read_text(encoding="utf-8")
    assert "result_availability_delay_hours" in metadata
    assert "not a recorded publication time" in metadata or "modeling" in metadata
    naive = datetime(2018, 8, 1)
    assert naive.tzinfo is None
