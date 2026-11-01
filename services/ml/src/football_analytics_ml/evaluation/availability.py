"""Compare feature matrices built under different availability-delay assumptions.

None of the delays is a recorded provider publication time. A delay is not
selected because its validation metric is better.
"""

from __future__ import annotations

from typing import Any

import pandas as pd

from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.evaluation.protocol import DEVELOPMENT_VALIDATION_SEASONS, HISTORICAL_TRAINING_SEASONS
from football_analytics_ml.features.registry import FEATURE_NAMES
from football_analytics_ml.models.elo_baseline import EloBaseline

AVAILABILITY_DELAYS_HOURS = (3.0, 12.0, 24.0)
ASSUMPTION = (
    "The 3-hour, 12-hour, and 24-hour delays are modeling assumptions. "
    "None of them is a recorded historical source publication time. "
    "The comparison does not choose the delay with the better metric."
)


def compare_availability_frames(frames: dict[float, pd.DataFrame]) -> dict[str, Any]:
    """Count feature cells that change between each pair of delay assumptions."""
    if set(frames) != set(AVAILABILITY_DELAYS_HOURS):
        raise ValueError("frames must contain the 3-hour, 12-hour, and 24-hour datasets")
    indexed = {delay: frame.set_index(frame["match_id"].astype(str)).sort_index() for delay, frame in frames.items()}
    shared = indexed[3.0].index
    for delay, frame in indexed.items():
        shared = shared.intersection(frame.index)
    pairs: list[dict[str, Any]] = []
    for left_delay, right_delay in ((3.0, 12.0), (3.0, 24.0), (12.0, 24.0)):
        pairs.append(_pair(indexed[left_delay], indexed[right_delay], shared, left_delay, right_delay))
    coverage = {
        str(delay): _missing_coverage(frame.loc[shared])
        for delay, frame in indexed.items()
    }
    return {
        "assumption": ASSUMPTION,
        "shared_matches": int(len(shared)),
        "row_counts": {str(delay): int(len(frame)) for delay, frame in frames.items()},
        "pairs": pairs,
        "missing_value_coverage": coverage,
        "used_for_model_selection": False,
    }


def elo_validation_metrics(
    frames: dict[float, pd.DataFrame],
    *,
    train_seasons: tuple[str, ...] = HISTORICAL_TRAINING_SEASONS,
    validation_seasons: tuple[str, ...] = DEVELOPMENT_VALIDATION_SEASONS,
    regularization_c: float = 10.0,
    random_seed: int = 42,
) -> dict[str, Any]:
    """Fit the frozen Elo baseline on the same seasons under each delay.

    Training uses the historical development seasons only. Exposed evaluation
    seasons stay out of the fit. The metric is a sensitivity report, not a
    reason to prefer a delay.
    """
    results: dict[str, Any] = {}
    for delay, frame in frames.items():
        seasons = frame["season_name"].astype(str)
        train = frame.loc[seasons.isin(train_seasons)].copy()
        validation = frame.loc[seasons.isin(validation_seasons)].copy()
        predictions_by_id: dict[str, Any] = {}
        for competition_id, train_group in train.groupby(train["competition_id"].astype(str), sort=True):
            model = EloBaseline(regularization_c=regularization_c, random_seed=random_seed)
            model.fit(train_group.reset_index(drop=True))
            validation_group = validation.loc[validation["competition_id"].astype(str) == str(competition_id)]
            if validation_group.empty:
                continue
            for item in model.predict(validation_group.reset_index(drop=True)):
                predictions_by_id[item.match_id] = item
        ordered = validation.sort_values(["kickoff_time", "match_id"], kind="mergesort")
        predictions = [predictions_by_id[match_id] for match_id in ordered["match_id"].astype(str)]
        results[str(delay)] = {
            "matches": int(len(ordered)),
            "log_loss": multiclass_log_loss(predictions, ordered["match_result"])["log_loss"],
            "brier_score": multiclass_brier_score(predictions, ordered["match_result"]),
            "parameters_held_fixed": {
                "regularization_c": regularization_c,
                "random_seed": random_seed,
                "elo_features": "dataset elo_difference column",
            },
        }
    return {
        "assumption": ASSUMPTION,
        "train_seasons": list(train_seasons),
        "validation_seasons": list(validation_seasons),
        "model": "elo_baseline",
        "used_for_model_selection": False,
        "delays": results,
    }


def _pair(
    left: pd.DataFrame,
    right: pd.DataFrame,
    shared: pd.Index,
    left_delay: float,
    right_delay: float,
) -> dict[str, Any]:
    changed_features: dict[str, int] = {}
    feature_cells = 0
    affected: set[str] = set()
    seasons = left.loc[shared, "season_name"].astype(str) if "season_name" in left.columns else pd.Series("", index=shared)
    for feature in FEATURE_NAMES:
        if feature not in left.columns or feature not in right.columns:
            continue
        a = pd.to_numeric(left.loc[shared, feature], errors="coerce").astype("float64")
        b = pd.to_numeric(right.loc[shared, feature], errors="coerce").astype("float64")
        both_missing = a.isna() & b.isna()
        null_mismatch = a.isna() != b.isna()
        value_gap = a.sub(b).abs().gt(1e-8)
        different = ~both_missing & (null_mismatch | value_gap.fillna(False))
        different = different.fillna(False)
        count = int(different.sum())
        if count:
            changed_features[feature] = count
            feature_cells += count
            affected.update(seasons.loc[different].astype(str).unique())
    label_mismatch = 0
    if "match_result" in left.columns:
        label_mismatch = int((left.loc[shared, "match_result"].astype(str) != right.loc[shared, "match_result"].astype(str)).sum())
    return {
        "left_delay_hours": left_delay,
        "right_delay_hours": right_delay,
        "feature_cells_different": feature_cells,
        "features_with_differences": changed_features,
        "affected_seasons": sorted(affected),
        "label_mismatches": label_mismatch,
    }


def _missing_coverage(frame: pd.DataFrame) -> dict[str, float]:
    coverage: dict[str, float] = {}
    for feature in FEATURE_NAMES:
        if feature not in frame.columns or frame.empty:
            continue
        coverage[feature] = float(frame[feature].isna().mean())
    changed = {name: rate for name, rate in coverage.items()}
    return {
        "columns": len(changed),
        "mean_null_rate": float(sum(changed.values()) / len(changed)) if changed else None,
    }
