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
from datetime import date, datetime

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


def infer_ongoing_season_names(names: Sequence[str], today: date | datetime) -> list[str]:
    """Seasons that should not be used as a completed evaluation period.

    A split season YYYY/ZZZZ is treated as finished on 1 July of ZZZZ. That is a
    scheduling assumption for leagues that end in May, not a provider status.
    A calendar season is ongoing throughout that calendar year.
    """
    day = today.date() if isinstance(today, datetime) else today
    ongoing: list[str] = []
    for name in names:
        if _season_is_ongoing(str(name), day):
            ongoing.append(str(name))
    return ongoing


def reserve_recent_complete_seasons(
    frame: pd.DataFrame,
    *,
    test_seasons: int,
    validation_seasons: int = 1,
    ongoing_season_names: Sequence[str] = (),
    season_column: str = "season_id",
    season_name_column: str = "season_name",
    kickoff_column: str = "kickoff_time",
) -> ChronologicalSplit:
    """Hold out the most recent completed seasons and keep an earlier validation block.

    Ongoing seasons are removed before the assignment. They are not the test set.
    """
    if test_seasons < 1:
        raise ValueError("test_seasons must be positive")
    if validation_seasons < 0:
        raise ValueError("validation_seasons must be zero or positive")
    working, exclusion_note = _without_ongoing(frame, ongoing_season_names, season_name_column)
    if working.empty:
        raise ValueError("No completed seasons remain after excluding the ongoing season")
    order = _season_order(working, season_column, kickoff_column)
    if len(order) < test_seasons + validation_seasons + 1:
        raise ValueError("Not enough completed seasons for the requested split")
    test_ids = order[-test_seasons:]
    if validation_seasons:
        validation_ids = order[-(test_seasons + validation_seasons) : -test_seasons]
    else:
        validation_ids = []
    train_ids = order[: len(order) - test_seasons - validation_seasons]
    split = split_by_seasons(
        working,
        train_seasons=train_ids,
        validation_seasons=validation_ids,
        test_seasons=test_ids,
        season_column=season_column,
        kickoff_column=kickoff_column,
    )
    return _with_note(split, exclusion_note)


def walk_forward_season_splits(
    frame: pd.DataFrame,
    *,
    min_train_seasons: int,
    validation_seasons: int = 1,
    test_seasons: int = 1,
    ongoing_season_names: Sequence[str] = (),
    season_column: str = "season_id",
    season_name_column: str = "season_name",
    kickoff_column: str = "kickoff_time",
) -> WalkForwardSplit:
    """Expanding season walk-forward. Evaluation seasons do not overlap."""
    if min_train_seasons < 1 or test_seasons < 1 or validation_seasons < 0:
        raise ValueError("min_train_seasons and test_seasons must be positive")
    working, exclusion_note = _without_ongoing(frame, ongoing_season_names, season_name_column)
    order = _season_order(working, season_column, kickoff_column)
    warning = split_warning(working)
    if exclusion_note:
        warning = exclusion_note if warning is None else f"{warning} {exclusion_note}"
    step = validation_seasons + test_seasons
    folds: list[ChronologicalSplit] = []
    cursor = min_train_seasons
    while cursor + step <= len(order):
        train_ids = order[:cursor]
        validation_ids = order[cursor : cursor + validation_seasons]
        test_ids = order[cursor + validation_seasons : cursor + step]
        selected = set(train_ids + validation_ids + test_ids)
        subset = working.loc[working[season_column].astype(str).isin(selected)].reset_index(drop=True)
        split = split_by_seasons(
            subset,
            train_seasons=train_ids,
            validation_seasons=validation_ids,
            test_seasons=test_ids,
            season_column=season_column,
            kickoff_column=kickoff_column,
        )
        folds.append(ChronologicalSplit(split.train, split.validation, split.test, warning))
        cursor += step
    evaluated: list[str] = []
    for fold in folds:
        evaluated.extend(fold.validation["match_id"].astype(str).tolist())
        evaluated.extend(fold.test["match_id"].astype(str).tolist())
    if len(evaluated) != len(set(evaluated)):
        raise ValueError("A match appears in more than one walk-forward evaluation window")
    if not folds:
        extra = "Not enough seasons for a walk-forward fold."
        warning = extra if warning is None else f"{warning} {extra}"
    return WalkForwardSplit(tuple(folds), warning)


def _season_is_ongoing(name: str, today: date) -> bool:
    parts = name.split("/")
    if len(parts) == 2 and all(part.isdigit() and len(part) == 4 for part in parts):
        return today < date(int(parts[1]), 7, 1)
    if name.isdigit() and len(name) == 4:
        year = int(name)
        return date(year, 1, 1) <= today <= date(year, 12, 31)
    return False


def _without_ongoing(
    frame: pd.DataFrame,
    ongoing_season_names: Sequence[str],
    season_name_column: str,
) -> tuple[pd.DataFrame, str | None]:
    ongoing = {str(name) for name in ongoing_season_names}
    if not ongoing:
        return frame.reset_index(drop=True), None
    if season_name_column not in frame.columns:
        raise ValueError("season_name is required to exclude an ongoing season")
    mask = ~frame[season_name_column].astype(str).isin(ongoing)
    excluded = sorted(set(frame.loc[~mask, season_name_column].astype(str)))
    note = None if not excluded else "Excluded ongoing seasons from the evaluation split: " + ", ".join(excluded)
    return frame.loc[mask].reset_index(drop=True), note


def _season_order(frame: pd.DataFrame, season_column: str, kickoff_column: str) -> list[str]:
    ordered = _ordered(frame, kickoff_column)
    seen: list[str] = []
    for season_id in ordered[season_column].astype(str):
        if season_id not in seen:
            seen.append(season_id)
    return seen


def _with_note(split: ChronologicalSplit, note: str | None) -> ChronologicalSplit:
    if not note:
        return split
    warning = note if split.warning is None else f"{split.warning} {note}"
    return ChronologicalSplit(split.train, split.validation, split.test, warning)
