"""Small diagnostics over stored prospective predictions."""

from __future__ import annotations

from collections import Counter
from datetime import datetime, timezone
from typing import Any

import numpy as np
import pandas as pd


def build_monitoring_report(
    predictions: list[dict[str, Any]],
    evaluation: dict[str, Any] | None = None,
    *,
    reference: pd.DataFrame | None = None,
    feature_rows: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    freshness = Counter(str(row.get("freshness_status") or "unknown") for row in predictions)
    timing = Counter(str(row.get("timing") or "unknown") for row in predictions)
    models = Counter(str(row.get("model_name") or "unknown") for row in predictions)
    invalid = 0
    for row in predictions:
        try:
            values = np.array([float(row["home_win"]), float(row["draw"]), float(row["away_win"])], dtype=float)
        except (KeyError, TypeError, ValueError):
            invalid += 1
            continue
        if not np.isfinite(values).all() or (values < -1e-6).any() or (values > 1 + 1e-6).any():
            invalid += 1
        elif abs(float(values.sum()) - 1.0) > 1e-3:
            invalid += 1
    leagues = Counter(str(row.get("competition_name") or "unknown") for row in predictions)
    return {
        "kind": "prospective_monitoring",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "prediction_volume": len(predictions),
        "by_model": dict(models),
        "by_freshness": dict(freshness),
        "by_timing": dict(timing),
        "by_league": dict(leagues),
        "invalid_probabilities": invalid,
        "feature_distribution": _distribution_shift(reference, feature_rows or []),
        "evaluation": None
        if evaluation is None
        else {
            "policy_name": evaluation.get("policy_name"),
            "completed_comparison_matches": evaluation.get("completed_comparison_matches"),
            "pending": evaluation.get("pending"),
            "per_model": evaluation.get("per_model"),
            "superiority_established": False,
        },
        "notes": [
            "Missing feature values are not treated as zero.",
            "Retrospective ledgers are not included in this report.",
            "Volume and score summaries do not establish model superiority.",
        ],
    }


def _distribution_shift(reference: pd.DataFrame | None, feature_rows: list[dict[str, Any]]) -> dict[str, Any]:
    if reference is None or reference.empty or not feature_rows:
        return {"compared": False, "reason": "No reference frame or no stored feature snapshots were supplied."}
    current = pd.DataFrame(feature_rows)
    shared = [column for column in reference.columns if column in current.columns and pd.api.types.is_numeric_dtype(reference[column])]
    shifts = []
    for column in shared:
        reference_values = pd.to_numeric(reference[column], errors="coerce")
        current_values = pd.to_numeric(current[column], errors="coerce")
        if int(reference_values.notna().sum()) < 20 or int(current_values.notna().sum()) < 5:
            continue
        scale = float(reference_values.std(skipna=True) or 0.0)
        difference = float(current_values.mean(skipna=True) - reference_values.mean(skipna=True))
        if scale > 0 and abs(difference) > 2 * scale:
            shifts.append({"feature": column, "mean_difference": difference, "reference_std": scale})
    return {"compared": True, "flagged_features": shifts[:25], "flagged_count": len(shifts)}
