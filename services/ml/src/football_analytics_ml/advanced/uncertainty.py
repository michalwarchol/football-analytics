"""Season-block and competition-block resampling of paired log-loss differences."""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd


def grouped_mean_interval(
    differences: np.ndarray,
    groups: pd.Series,
    *,
    resamples: int,
    seed: int,
) -> dict[str, Any]:
    """Mean of paired differences and a percentile interval from grouped draws.

    ``differences`` is model log loss minus reference log loss. A negative mean
    favors the model. Groups are drawn with replacement.
    """
    if resamples < 1:
        raise ValueError("resamples must be positive")
    values = np.asarray(differences, dtype=float)
    labels = groups.astype(str).reset_index(drop=True)
    if len(values) != len(labels):
        raise ValueError("differences and groups have different lengths")
    unique = list(pd.unique(labels))
    if len(unique) < 2:
        return {
            "mean_difference": float(values.mean()) if len(values) else None,
            "interval_low": None,
            "interval_high": None,
            "resamples": 0,
            "groups": len(unique),
            "interval_available": False,
            "reason": "Fewer than two groups are available, so a grouped interval was not estimated.",
        }
    buckets = {name: values[labels.eq(name).to_numpy()] for name in unique}
    rng = np.random.default_rng(seed)
    stats = np.empty(resamples, dtype=float)
    for index in range(resamples):
        drawn = rng.choice(unique, size=len(unique), replace=True)
        sample = np.concatenate([buckets[name] for name in drawn])
        stats[index] = float(sample.mean())
    low, high = np.quantile(stats, [0.05, 0.95])
    return {
        "mean_difference": float(values.mean()),
        "interval_low": float(low),
        "interval_high": float(high),
        "resamples": resamples,
        "groups": len(unique),
        "interval_available": True,
        "covers_zero": bool(low <= 0.0 <= high),
        "definition": "5th and 95th percentiles of grouped resample means. This is not a betting edge.",
    }
