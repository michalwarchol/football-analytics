"""Expanding-window evaluation with a schedule fixed before the run.

Hyperparameters are an input. This module does not search them and it does
not read a later fold while fitting an earlier one.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pandas as pd

from football_analytics_ml.dataset.splits import ChronologicalSplit, walk_forward_season_splits
from football_analytics_ml.models.base import MatchPrediction

ModelFactory = Callable[[], Any]


def season_walk_forward(
    frame: pd.DataFrame,
    *,
    factory: ModelFactory,
    min_train_seasons: int,
    test_seasons: int,
    validation_seasons: int = 0,
    ongoing_season_names: list[str] | tuple[str, ...] = (),
    result_availability_delay_hours: float,
) -> dict[str, Any]:
    windows = walk_forward_season_splits(
        frame,
        min_train_seasons=min_train_seasons,
        validation_seasons=validation_seasons,
        test_seasons=test_seasons,
        ongoing_season_names=ongoing_season_names,
        season_column="season_name",
    )
    folds: list[dict[str, Any]] = []
    predictions: list[dict[str, Any]] = []
    for index, split in enumerate(windows.folds):
        assert_available_before_cutoff(split, result_availability_delay_hours)
        model = factory()
        model.fit(split.train.reset_index(drop=True))
        fold_predictions = model.predict(split.test.reset_index(drop=True))
        _reject_train_overlap(split, fold_predictions)
        folds.append(
            {
                "fold": index,
                "train_seasons": sorted(set(split.train["season_name"].astype(str))),
                "test_seasons": sorted(set(split.test["season_name"].astype(str))),
                "train_matches": int(len(split.train)),
                "test_matches": int(len(split.test)),
                "train_kickoff_max": pd.Timestamp(split.train["kickoff_time"].max()).isoformat(),
                "test_cutoff_min": pd.Timestamp(split.test["prediction_cutoff"].min()).isoformat(),
            }
        )
        for item in fold_predictions:
            payload = item.as_dict()
            payload["fold"] = index
            predictions.append(payload)
    return {
        "warning": windows.warning,
        "folds": folds,
        "predictions": predictions,
        "hyperparameters_searched": False,
    }


def assert_available_before_cutoff(split: ChronologicalSplit, delay_hours: float) -> None:
    """Every training result must be knowable before the first evaluation cutoff."""
    if split.train.empty or split.test.empty:
        return
    first_cutoff = pd.to_datetime(split.test["prediction_cutoff"], utc=True).min()
    available_at = pd.to_datetime(split.train["kickoff_time"], utc=True) + pd.to_timedelta(delay_hours, unit="h")
    if bool((available_at >= first_cutoff).any()):
        raise ValueError("a training result is not available before the evaluation cutoff")
    if not split.validation.empty:
        validation_cutoff = pd.to_datetime(split.validation["prediction_cutoff"], utc=True).min()
        if bool((available_at >= validation_cutoff).any()):
            raise ValueError("a training result is not available before the validation cutoff")


def _reject_train_overlap(split: ChronologicalSplit, predictions: list[MatchPrediction]) -> None:
    training_ids = set(split.train["match_id"].astype(str))
    predicted_ids = [item.match_id for item in predictions]
    if len(predicted_ids) != len(set(predicted_ids)):
        raise ValueError("walk-forward produced a duplicate prediction")
    if training_ids & set(predicted_ids):
        raise ValueError("walk-forward predicted a training match")
