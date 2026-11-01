"""Class order and probability checks for three-way match outcomes.

Column 0 is a home win, column 1 is a draw, and column 2 is an away win.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from football_analytics_ml.models.base import OUTCOME_LABELS, InvalidPredictionError

CLASS_ORDER: tuple[str, ...] = OUTCOME_LABELS
LABEL_TO_INDEX: dict[str, int] = {label: index for index, label in enumerate(CLASS_ORDER)}
# Tree probabilities are float32. Values inside this band are rescaled so the
# stored vector sums to 1. Larger deviations are rejected.
PROBABILITY_SUM_TOLERANCE = 1e-5


def encode_results(results: pd.Series) -> np.ndarray:
    labels = results.astype(str)
    unknown = sorted(set(labels) - set(CLASS_ORDER))
    if unknown:
        raise ValueError("match_result contains labels outside H, D, A: " + ", ".join(unknown))
    return labels.map(LABEL_TO_INDEX).to_numpy(dtype=np.int64)


def validate_probability_matrix(matrix: np.ndarray) -> np.ndarray:
    """Return a finite H/D/A matrix. Each row sums to 1."""
    values = np.asarray(matrix, dtype=float)
    if values.ndim != 2 or values.shape[1] != 3:
        raise InvalidPredictionError("expected a probability matrix with three columns in order H, D, A")
    if values.size == 0:
        raise InvalidPredictionError("probability matrix has no rows")
    if not np.isfinite(values).all():
        raise InvalidPredictionError("probability matrix contains a non-finite value")
    if (values < -PROBABILITY_SUM_TOLERANCE).any() or (values > 1.0 + PROBABILITY_SUM_TOLERANCE).any():
        raise InvalidPredictionError("probability matrix contains a value outside [0, 1]")
    clipped = np.clip(values, 0.0, 1.0)
    totals = clipped.sum(axis=1)
    if not np.all(np.abs(totals - 1.0) <= PROBABILITY_SUM_TOLERANCE):
        raise InvalidPredictionError("home, draw, and away probabilities do not sum to 1")
    return clipped / totals[:, None]
