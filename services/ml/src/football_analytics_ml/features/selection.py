"""Choose model inputs without deleting columns from a stored dataset.

The feature registry and the exported frame stay complete. A column that is
entirely missing, or that has only one distinct value, is not a usable input.
Published points-per-game is kept in the dataset as null until a snapshot has
a publication timestamp before the cutoff.
"""

from __future__ import annotations

from collections.abc import Sequence

import pandas as pd

from football_analytics_ml.features.registry import FEATURE_NAMES


def unusable_feature_columns(frame: pd.DataFrame, columns: Sequence[str] | None = None) -> list[str]:
    """Columns that are entirely null or constant, in registry order."""
    selected = list(columns) if columns is not None else list(FEATURE_NAMES)
    unusable: list[str] = []
    for name in selected:
        if name not in frame.columns:
            continue
        values = frame[name]
        if values.nunique(dropna=False) <= 1:
            unusable.append(name)
    return unusable


def select_model_inputs(frame: pd.DataFrame, columns: Sequence[str] | None = None) -> list[str]:
    """Feature names that vary across rows.

    The frame is not modified. Callers that need a matrix should copy these
    columns. Missing values inside a selected column stay null.
    """
    selected = list(columns) if columns is not None else list(FEATURE_NAMES)
    excluded = set(unusable_feature_columns(frame, selected))
    return [name for name in selected if name in frame.columns and name not in excluded]
