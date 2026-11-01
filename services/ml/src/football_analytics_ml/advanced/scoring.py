"""Score booster probabilities with the existing multiclass definitions."""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.advanced.boosting import FittedBooster
from football_analytics_ml.advanced.probabilities import CLASS_ORDER
from football_analytics_ml.evaluation.calibration import calibration_report
from football_analytics_ml.evaluation.metrics import (
    evaluate_predictions,
    multiclass_brier_score,
    multiclass_log_loss,
    outcome_matrix,
    segment_metrics,
)
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities, validate_outcome_probabilities


def match_predictions(
    model: FittedBooster,
    frame: pd.DataFrame,
    *,
    model_name: str,
    model_version: str,
    probabilities: np.ndarray | None = None,
) -> list[MatchPrediction]:
    matrix = model.predict_proba(frame) if probabilities is None else probabilities
    if len(matrix) != len(frame):
        raise ValueError("probabilities and fixtures have different lengths")
    predictions: list[MatchPrediction] = []
    for row, values in zip(frame.itertuples(index=False), matrix, strict=True):
        home, draw, away = (float(values[0]), float(values[1]), float(values[2]))
        checked = validate_outcome_probabilities(home, draw, away)
        cutoff = pd.Timestamp(row.prediction_cutoff)
        if cutoff.tzinfo is None:
            cutoff = cutoff.tz_localize("UTC")
        else:
            cutoff = cutoff.tz_convert("UTC")
        predictions.append(
            MatchPrediction(
                match_id=str(row.match_id),
                model=model_name,
                model_version=model_version,
                probabilities=OutcomeProbabilities(checked.home_win, checked.draw, checked.away_win),
                prediction_cutoff=cutoff.to_pydatetime(),
                competition_id=str(row.competition_id),
            )
        )
    return predictions


def score_frame(
    model: FittedBooster,
    frame: pd.DataFrame,
    *,
    model_name: str,
    model_version: str,
    minimum_segment_matches: int,
    probabilities: np.ndarray | None = None,
) -> dict[str, Any]:
    predictions = match_predictions(
        model,
        frame,
        model_name=model_name,
        model_version=model_version,
        probabilities=probabilities,
    )
    metrics = evaluate_predictions(predictions, frame)
    metrics["per_class_log_loss"] = per_class_log_loss(predictions, frame["match_result"])
    metrics["per_class_log_loss_definition"] = (
        "Mean natural-log loss on the matches whose observed class is the named class. "
        "Clipping matches the multiclass log loss."
    )
    metrics["calibration"] = calibration_report(predictions, frame["match_result"])
    metrics["by_competition"] = segment_metrics(
        predictions, frame, "competition_name", minimum_matches=minimum_segment_matches
    )
    metrics["by_season"] = segment_metrics(
        predictions, frame, "season_name", minimum_matches=minimum_segment_matches
    )
    metrics["class_order"] = list(CLASS_ORDER)
    metrics["probability_label"] = model.probability_label
    loss = multiclass_log_loss(predictions, frame["match_result"])
    brier = multiclass_brier_score(predictions, frame["match_result"])
    if loss["log_loss"] != metrics["log_loss"] or brier != metrics["brier_score"]:
        raise RuntimeError("log loss or Brier score drifted from the shared metric definitions")
    return {"predictions": predictions, "metrics": metrics}


def per_class_log_loss(predictions: list[MatchPrediction], results: pd.Series) -> dict[str, float | None]:
    probabilities, observed, _clipped = outcome_matrix(predictions, results)
    chosen = -np.log(probabilities[np.arange(len(observed)), observed])
    summary: dict[str, float | None] = {}
    for index, label in enumerate(CLASS_ORDER):
        mask = observed == index
        summary[label] = None if not bool(mask.any()) else float(chosen[mask].mean())
    return summary


def per_match_log_loss(probabilities: np.ndarray, results: pd.Series) -> np.ndarray:
    """Natural log loss of each match, using the same clip as the published metric."""
    labels = results.astype(str).map({label: index for index, label in enumerate(CLASS_ORDER)}).to_numpy(dtype=int)
    raw = np.asarray(probabilities, dtype=float)
    working = np.clip(raw, 1e-15, 1.0)
    clipped = np.any((raw < 1e-15) | (raw > 1.0), axis=1)
    if bool(np.any(clipped)):
        working = working / working.sum(axis=1, keepdims=True)
    return -np.log(working[np.arange(len(labels)), labels])
