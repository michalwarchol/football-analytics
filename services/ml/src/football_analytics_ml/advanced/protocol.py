"""Season roles for Phase 4. Exposed seasons are report-only."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime

import pandas as pd

from football_analytics_ml.advanced.config import AdvancedConfig
from football_analytics_ml.dataset.splits import infer_ongoing_season_names
from football_analytics_ml.evaluation.protocol import EXPOSED_EVALUATION_SEASONS


@dataclass(frozen=True)
class SearchWindow:
    fit_seasons: tuple[str, ...]
    early_stopping_season: str
    score_season: str


@dataclass(frozen=True)
class ProtocolFrames:
    train: pd.DataFrame
    validation: pd.DataFrame
    exposed: pd.DataFrame
    excluded_ongoing: tuple[str, ...]


def assert_development_seasons(seasons: list[str] | tuple[str, ...], *, purpose: str) -> None:
    overlap = sorted(set(seasons) & set(EXPOSED_EVALUATION_SEASONS))
    if overlap:
        raise ValueError(f"{purpose} includes exposed evaluation seasons: " + ", ".join(overlap))


def assert_not_ongoing(seasons: list[str] | tuple[str, ...], today: date | datetime, *, purpose: str) -> None:
    ongoing = set(infer_ongoing_season_names(list(seasons), today))
    overlap = sorted(ongoing & set(seasons))
    if overlap:
        raise ValueError(f"{purpose} includes an ongoing season: " + ", ".join(overlap))


def search_windows(train_seasons: tuple[str, ...], *, min_train_seasons: int) -> tuple[SearchWindow, ...]:
    """Expanding windows inside the historical training block.

    The scored season is not used to grow trees or to stop them. The last
    season of the training window is used only for early stopping.
    """
    assert_development_seasons(train_seasons, purpose="hyperparameter search")
    if min_train_seasons < 2 or min_train_seasons >= len(train_seasons):
        raise ValueError("not enough historical seasons for a search window")
    windows: list[SearchWindow] = []
    for end in range(min_train_seasons, len(train_seasons)):
        training = train_seasons[:end]
        windows.append(
            SearchWindow(
                fit_seasons=training[:-1],
                early_stopping_season=training[-1],
                score_season=train_seasons[end],
            )
        )
    if not windows:
        raise ValueError("hyperparameter search produced no chronological windows")
    return tuple(windows)


def frozen_walk_forward_windows(train_seasons: tuple[str, ...], *, min_train_seasons: int) -> tuple[tuple[tuple[str, ...], str], ...]:
    """Expanding train, one scored season, with hyperparameters already frozen."""
    assert_development_seasons(train_seasons, purpose="frozen walk-forward")
    windows: list[tuple[tuple[str, ...], str]] = []
    for end in range(min_train_seasons, len(train_seasons)):
        windows.append((train_seasons[:end], train_seasons[end]))
    return tuple(windows)


def protocol_frames(frame: pd.DataFrame, config: AdvancedConfig, today: date | datetime) -> ProtocolFrames:
    assert_development_seasons(config.train_seasons, purpose="model training")
    assert_development_seasons(config.validation_seasons, purpose="development validation")
    assert_not_ongoing(config.train_seasons, today, purpose="model training")
    assert_not_ongoing(config.validation_seasons, today, purpose="development validation")
    assert_not_ongoing(config.exposed_seasons, today, purpose="exposed retrospective evaluation")
    seasons = frame["season_name"].astype(str)
    present = set(seasons)
    ongoing = tuple(infer_ongoing_season_names(sorted(present), today))
    if set(ongoing) & set(config.train_seasons + config.validation_seasons + config.exposed_seasons):
        raise ValueError("an ongoing season is assigned to training, validation, or exposed evaluation")
    assigned = set(config.train_seasons + config.validation_seasons + config.exposed_seasons)
    unexpected = sorted(present - assigned - set(ongoing))
    if unexpected:
        raise ValueError("dataset seasons are outside the Phase 4 protocol: " + ", ".join(unexpected))
    return ProtocolFrames(
        train=_slice(frame, config.train_seasons),
        validation=_slice(frame, config.validation_seasons),
        exposed=_slice(frame, config.exposed_seasons),
        excluded_ongoing=ongoing,
    )


def _slice(frame: pd.DataFrame, seasons: tuple[str, ...]) -> pd.DataFrame:
    selected = frame.loc[frame["season_name"].astype(str).isin(seasons)].copy()
    return selected.sort_values(["kickoff_time", "match_id"], kind="mergesort").reset_index(drop=True)
