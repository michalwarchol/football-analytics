"""Proper scoring rules and classification summaries for three-way match outcomes.

Multiclass Brier score, following Brier (1950):

```
BS = (1 / N) * sum_i sum_k (p_ik - y_ik)^2
```

``k`` is home win, draw, and away win. ``y_ik`` is 1 for the observed class and
0 otherwise. The score is not divided by the number of classes, so it lies in
``[0, 2]``. Lower is better.

Log loss uses the natural logarithm. Probabilities are clipped to
``[1e-15, 1]`` only inside the metric, after the model has already been
required to emit a valid distribution. The clip keeps a zero probability from
becoming an infinite float; clipped rows are counted and reported.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.models.base import OUTCOME_LABELS, MatchPrediction

_CLIP = 1e-15
_LABEL_INDEX = {label: index for index, label in enumerate(OUTCOME_LABELS)}


def outcome_matrix(predictions: list[MatchPrediction], results: pd.Series) -> tuple[np.ndarray, np.ndarray, int]:
    if len(predictions) != len(results):
        raise ValueError("predictions and results have different lengths")
    if not predictions:
        raise ValueError("no predictions to score")
    probabilities = np.asarray([item.probabilities.as_array() for item in predictions], dtype=float)
    observed = np.asarray([_LABEL_INDEX[str(label)] for label in results.astype(str)], dtype=int)
    clipped_rows = int(np.any((probabilities < _CLIP) | (probabilities > 1.0), axis=1).sum())
    working = np.clip(probabilities, _CLIP, 1.0)
    if clipped_rows:
        working = working / working.sum(axis=1, keepdims=True)
    return working, observed, clipped_rows


def multiclass_log_loss(predictions: list[MatchPrediction], results: pd.Series) -> dict[str, float | int]:
    probabilities, observed, clipped_rows = outcome_matrix(predictions, results)
    chosen = probabilities[np.arange(len(observed)), observed]
    return {
        "log_loss": float(-np.mean(np.log(chosen))),
        "clipped_rows": clipped_rows,
        "matches": int(len(observed)),
    }


def multiclass_brier_score(predictions: list[MatchPrediction], results: pd.Series) -> float:
    probabilities, observed, _clipped = outcome_matrix(predictions, results)
    one_hot = np.zeros_like(probabilities)
    one_hot[np.arange(len(observed)), observed] = 1.0
    return float(np.mean(np.sum((probabilities - one_hot) ** 2, axis=1)))


def accuracy(predictions: list[MatchPrediction], results: pd.Series) -> float:
    predicted = predicted_labels(predictions)
    actual = results.astype(str).to_numpy()
    return float(np.mean(predicted == actual))


def predicted_labels(predictions: list[MatchPrediction]) -> np.ndarray:
    """Argmax over home, draw, away. Equal probabilities resolve in that order."""
    probabilities = np.asarray([item.probabilities.as_array() for item in predictions], dtype=float)
    return np.asarray(OUTCOME_LABELS, dtype=object)[np.argmax(probabilities, axis=1)]


def confusion_matrix(predictions: list[MatchPrediction], results: pd.Series) -> dict[str, Any]:
    predicted = predicted_labels(predictions)
    actual = results.astype(str).to_numpy()
    matrix = [[int(np.sum((actual == actual_label) & (predicted == predicted_label))) for predicted_label in OUTCOME_LABELS] for actual_label in OUTCOME_LABELS]
    return {"labels": list(OUTCOME_LABELS), "matrix": matrix, "rows": "actual", "columns": "predicted"}


def per_class_metrics(predictions: list[MatchPrediction], results: pd.Series) -> dict[str, dict[str, float | int]]:
    probabilities, observed, _clipped = outcome_matrix(predictions, results)
    predicted = np.argmax(probabilities, axis=1)
    summary: dict[str, dict[str, float | int]] = {}
    for label, index in _LABEL_INDEX.items():
        truth = observed == index
        guess = predicted == index
        support = int(truth.sum())
        true_positive = int(np.sum(truth & guess))
        precision = true_positive / int(guess.sum()) if int(guess.sum()) else 0.0
        recall = true_positive / support if support else 0.0
        one_hot = truth.astype(float)
        summary[label] = {
            "support": support,
            "precision": float(precision),
            "recall": float(recall),
            "mean_predicted_probability": float(probabilities[:, index].mean()),
            "observed_frequency": float(one_hot.mean()),
            "brier": float(np.mean((probabilities[:, index] - one_hot) ** 2)),
        }
    return summary


def goal_metrics(predictions: list[MatchPrediction], frame: pd.DataFrame) -> dict[str, float | int | None]:
    if any(item.expected_goals is None for item in predictions):
        return {"available": 0}
    home = frame["home_goals"].to_numpy(dtype=float)
    away = frame["away_goals"].to_numpy(dtype=float)
    expected_home = np.asarray([item.expected_goals.home for item in predictions if item.expected_goals is not None], dtype=float)
    expected_away = np.asarray([item.expected_goals.away for item in predictions if item.expected_goals is not None], dtype=float)
    score_probability = []
    mass = []
    for item, home_goals, away_goals in zip(predictions, home, away, strict=True):
        if item.observed_score_probability is None:
            return {"available": 0}
        score_probability.append(item.observed_score_probability)
        if item.score_distribution is None:
            return {"available": 0}
        mass.append(item.score_distribution.captured_mass + item.score_distribution.tail_probability)
    score_probability_array = np.clip(np.asarray(score_probability, dtype=float), _CLIP, 1.0)
    return {
        "available": 1,
        "matches": int(len(predictions)),
        "mae_home_goals": float(np.mean(np.abs(expected_home - home))),
        "mae_away_goals": float(np.mean(np.abs(expected_away - away))),
        "mae_total_goals": float(np.mean(np.abs((expected_home + expected_away) - (home + away)))),
        "rmse_total_goals": float(np.sqrt(np.mean(((expected_home + expected_away) - (home + away)) ** 2))),
        "exact_score_log_loss": float(-np.mean(np.log(score_probability_array))),
        "mean_exact_score_probability": float(np.mean(score_probability_array)),
        "mean_captured_mass_plus_tail": float(np.mean(mass)),
    }


def evaluate_predictions(predictions: list[MatchPrediction], frame: pd.DataFrame) -> dict[str, Any]:
    aligned = _align(predictions, frame)
    results = aligned["match_result"]
    log_loss = multiclass_log_loss(predictions, results)
    return {
        "matches": int(len(predictions)),
        "log_loss": log_loss["log_loss"],
        "log_loss_clipped_rows": log_loss["clipped_rows"],
        "brier_score": multiclass_brier_score(predictions, results),
        "brier_score_definition": "mean over matches of the sum of squared errors across home win, draw, and away win; range [0, 2]",
        "accuracy": accuracy(predictions, results),
        "per_class": per_class_metrics(predictions, results),
        "confusion_matrix": confusion_matrix(predictions, results),
        "goals": goal_metrics(predictions, aligned),
    }


def _align(predictions: list[MatchPrediction], frame: pd.DataFrame) -> pd.DataFrame:
    order = {match_id: position for position, match_id in enumerate(match.match_id for match in predictions)}
    aligned = frame.copy()
    aligned["_order"] = aligned["match_id"].astype(str).map(order)
    if aligned["_order"].isna().any():
        raise ValueError("frame contains a match without a prediction")
    if len(aligned) != len(predictions):
        raise ValueError("frame and predictions do not contain the same matches")
    return aligned.sort_values("_order").drop(columns="_order").reset_index(drop=True)


def segment_metrics(
    predictions: list[MatchPrediction],
    frame: pd.DataFrame,
    column: str,
    *,
    minimum_matches: int,
) -> dict[str, dict[str, Any]]:
    if column not in frame.columns:
        return {}
    by_id = {item.match_id: item for item in predictions}
    segments: dict[str, dict[str, Any]] = {}
    for name, group in frame.groupby(frame[column].astype(str), sort=True):
        if len(group) < minimum_matches:
            continue
        ordered = [by_id[match_id] for match_id in group["match_id"].astype(str)]
        scored = evaluate_predictions(ordered, group.reset_index(drop=True))
        segments[str(name)] = {
            "matches": scored["matches"],
            "log_loss": scored["log_loss"],
            "brier_score": scored["brier_score"],
            "accuracy": scored["accuracy"],
        }
    return segments


def finite_metric(value: float) -> float:
    if not math.isfinite(value):
        raise ValueError("metric is not finite")
    return value
