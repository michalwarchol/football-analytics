"""Built-in importance and permutation importance on development validation.

Permutation importance is a change in log loss after shuffling one column.
It is not a causal effect. Correlated features share credit. Exposed seasons
are not used.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.advanced.boosting import FittedBooster, builtin_importance
from football_analytics_ml.advanced.preprocessing import MISSING_INDICATOR_SUFFIX
from football_analytics_ml.advanced.scoring import per_match_log_loss
from football_analytics_ml.features.cross_registry import VARIANT_C_FEATURES


def importance_report(
    model: FittedBooster,
    validation: pd.DataFrame,
    *,
    repeats: int,
    seed: int,
) -> dict[str, Any]:
    if repeats < 1:
        raise ValueError("permutation repeats must be positive")
    matrix = model.preprocessor.transform(validation)
    base = model.predict_proba_matrix(matrix)
    base_loss = float(per_match_log_loss(base, validation["match_result"]).mean())
    rng = np.random.default_rng(seed)
    rows: list[dict[str, float | str]] = []
    for name in matrix.columns:
        increases: list[float] = []
        for _ in range(repeats):
            shuffled = matrix.copy()
            shuffled[name] = rng.permutation(shuffled[name].to_numpy())
            loss = float(per_match_log_loss(model.predict_proba_matrix(shuffled), validation["match_result"]).mean())
            increases.append(loss - base_loss)
        rows.append(
            {
                "feature": name,
                "mean_log_loss_increase": float(np.mean(increases)),
            }
        )
    rows.sort(key=lambda item: (-float(item["mean_log_loss_increase"]), str(item["feature"])))
    cross_names = set(VARIANT_C_FEATURES)
    cross_increase = 0.0
    league_increase = 0.0
    for item in rows:
        feature = str(item["feature"])
        source = feature[: -len(MISSING_INDICATOR_SUFFIX)] if feature.endswith(MISSING_INDICATOR_SUFFIX) else feature
        value = float(item["mean_log_loss_increase"])
        if source in cross_names:
            cross_increase += value
        else:
            league_increase += value
    return {
        "method": "column permutation on development validation",
        "repeats": repeats,
        "random_seed": seed,
        "baseline_log_loss": base_loss,
        "exposed_seasons_used": False,
        "interpretation": (
            "A positive value means shuffling the column increased log loss. "
            "Importance is not causation. Correlated features share credit."
        ),
        "builtin": builtin_importance(model),
        "permutation": rows,
        "summed_permutation_increase": {
            "league_features": league_increase,
            "cross_competition_features": cross_increase,
        },
    }
