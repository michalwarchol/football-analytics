"""Chronological dataset splits.

Rows are never shuffled. A match belongs to at most one of train, validation,
and test inside a single split. Walk-forward training windows expand, so a
match that was evaluated in an earlier fold can be part of a later fold's
training rows. Evaluation windows do not overlap.

Fitting a scaler, encoder, or imputation rule on validation or test rows is
out of scope for this helper. Use ``fit_rows`` when a later phase fits
preprocessing.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

import pandas as pd

SINGLE_SEASON_WARNING = (
    "The dataset covers fewer than two seasons. A chronological split of this sample "
    "is not sufficient evidence of model performance."
)


@dataclass(frozen=True)
class ChronologicalSplit:
    train: pd.DataFrame
    validation: pd.DataFrame
    test: pd.DataFrame
    warning: str | None


@dataclass(frozen=True)
class WalkForwardSplit:
    folds: tuple[ChronologicalSplit, ...]
    warning: str | None


def split_warning(frame: pd.DataFrame) -> str | None:
    messages: list[str] = []
    if "season_id" not in frame.columns or frame["season_id"].nunique(dropna=True) < 2:
        messages.append(SINGLE_SEASON_WARNING)
    if len(frame) < 100:
        messages.append("Fewer than 100 labeled matches are available. Split metrics would be high-variance.")
    return " ".join(messages) or None


def fit_rows(split: ChronologicalSplit) -> pd.DataFrame:
    """Training rows only. Do not fit preprocessing on validation or test."""
    return split.train.copy()


def split_by_dates(
    frame: pd.DataFrame,
    *,
    train_end: datetime,
    validation_end: datetime,
    kickoff_column: str = "kickoff_time",
) -> ChronologicalSplit:
    """Train is strictly before ``train_end``. Test is at or after ``validation_end``."""
    if _as_utc(train_end) > _as_utc(validation_end):
        raise ValueError("train_end must be at or before validation_end")
    ordered = _ordered(frame, kickoff_column)
    kickoff = pd.to_datetime(ordered[kickoff_column], utc=True)
    train_end_ts = _as_utc(train_end)
    validation_end_ts = _as_utc(validation_end)
    train = ordered.loc[kickoff < train_end_ts].reset_index(drop=True)
    validation = ordered.loc[(kickoff >= train_end_ts) & (kickoff < validation_end_ts)].reset_index(drop=True)
    test = ordered.loc[kickoff >= validation_end_ts].reset_index(drop=True)
    _assert_split(train, validation, test, kickoff_column)
    return ChronologicalSplit(train, validation, test, split_warning(ordered))


def split_by_seasons(
    frame: pd.DataFrame,
    *,
    train_seasons: Sequence[str],
    validation_seasons: Sequence[str],
    test_seasons: Sequence[str],
    season_column: str = "season_id",
    kickoff_column: str = "kickoff_time",
) -> ChronologicalSplit:
    """Assign each season to one subset and reject a split that runs backwards in time."""
    train_set = set(train_seasons)
    validation_set = set(validation_seasons)
    test_set = set(test_seasons)
    if train_set & validation_set or train_set & test_set or validation_set & test_set:
        raise ValueError("A season is assigned to more than one subset")
    present = set(frame[season_column].astype(str))
    missing = present - (train_set | validation_set | test_set)
    if missing:
        raise ValueError("Seasons were not assigned to a split: " + ", ".join(sorted(missing)))
    ordered = _ordered(frame, kickoff_column)
    seasons = ordered[season_column].astype(str)
    train = ordered.loc[seasons.isin(train_set)].reset_index(drop=True)
    validation = ordered.loc[seasons.isin(validation_set)].reset_index(drop=True)
    test = ordered.loc[seasons.isin(test_set)].reset_index(drop=True)
    _assert_split(train, validation, test, kickoff_column)
    return ChronologicalSplit(train, validation, test, split_warning(ordered))


def walk_forward_splits(
    frame: pd.DataFrame,
    *,
    min_train_matches: int,
    validation_matches: int,
    test_matches: int,
    kickoff_column: str = "kickoff_time",
) -> WalkForwardSplit:
    """Expanding-train walk-forward folds with non-overlapping evaluation windows."""
    if min_train_matches < 1 or test_matches < 1 or validation_matches < 0:
        raise ValueError("min_train_matches and test_matches must be positive")
    ordered = _ordered(frame, kickoff_column)
    warning = split_warning(ordered)
    folds: list[ChronologicalSplit] = []
    cursor = min_train_matches
    step = validation_matches + test_matches
    while cursor + step <= len(ordered):
        train = ordered.iloc[:cursor].reset_index(drop=True)
        validation = ordered.iloc[cursor : cursor + validation_matches].reset_index(drop=True)
        test_start = cursor + validation_matches
        test = ordered.iloc[test_start : test_start + test_matches].reset_index(drop=True)
        _assert_split(train, validation, test, kickoff_column)
        folds.append(ChronologicalSplit(train, validation, test, warning))
        cursor += step
    evaluated: list[str] = []
    for fold in folds:
        evaluated.extend(fold.validation["match_id"].astype(str).tolist())
        evaluated.extend(fold.test["match_id"].astype(str).tolist())
    if len(evaluated) != len(set(evaluated)):
        raise ValueError("A match appears in more than one walk-forward evaluation window")
    if not folds:
        extra = "Not enough matches for a walk-forward fold."
        warning = extra if warning is None else f"{warning} {extra}"
    return WalkForwardSplit(tuple(folds), warning)


def _ordered(frame: pd.DataFrame, kickoff_column: str) -> pd.DataFrame:
    return frame.sort_values([kickoff_column, "match_id"], kind="mergesort").reset_index(drop=True)


def _assert_split(train: pd.DataFrame, validation: pd.DataFrame, test: pd.DataFrame, kickoff_column: str) -> None:
    populated = [subset for subset in (train, validation, test) if len(subset)]
    for earlier, later in zip(populated, populated[1:], strict=False):
        if earlier[kickoff_column].max() > later[kickoff_column].min():
            raise ValueError("Split boundaries are not chronological")
    identifiers = (
        train["match_id"].astype(str).tolist()
        + validation["match_id"].astype(str).tolist()
        + test["match_id"].astype(str).tolist()
    )
    if len(identifiers) != len(set(identifiers)):
        raise ValueError("A match appears in more than one subset")


def _as_utc(value: datetime) -> pd.Timestamp:
    stamp = pd.Timestamp(value)
    if stamp.tzinfo is None:
        return stamp.tz_localize("UTC")
    return stamp.tz_convert("UTC")
