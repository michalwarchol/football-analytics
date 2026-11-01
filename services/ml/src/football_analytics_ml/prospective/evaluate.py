"""Score stored prospective predictions after real results exist."""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime, timezone
from typing import Any

import pandas as pd

from football_analytics_ml.evaluation.metrics import (
    accuracy,
    confusion_matrix,
    multiclass_brier_score,
    multiclass_log_loss,
    per_class_metrics,
)
from football_analytics_ml.models.base import MatchPrediction, validate_outcome_probabilities
from football_analytics_ml.prospective.ledger import aligned_model_sample, classify_match_outcome


def build_evaluation_report(
    predictions: list[dict[str, Any]],
    matches: list[dict[str, Any]],
    *,
    policy_name: str,
    observed_at: dict[str, datetime] | None = None,
) -> dict[str, Any]:
    outcomes = {}
    for match in matches:
        classified = classify_match_outcome(match)
        outcomes[str(match["match_id"])] = {
            **classified,
            "status": match.get("status"),
            "home_goals": match.get("home_goals"),
            "away_goals": match.get("away_goals"),
            "observed_at": None if observed_at is None else observed_at.get(str(match["match_id"])),
        }
    sample = aligned_model_sample(predictions, outcomes, policy_name=policy_name)
    per_model = {}
    for name, rows in sample["per_model"].items():
        per_model[name] = _metrics(rows, outcomes)
    comparison_rows = {
        name: [models[name] for models in sample["comparison"].values()]
        for name in ("xgboost_c", "elo")
    }
    comparison = {name: _metrics(rows, outcomes) for name, rows in comparison_rows.items()}
    leagues = _by_league(sample["comparison"])
    lead_hours = [
        float(row["actual_lead_hours"])
        for row in predictions
        if str(row.get("policy_name")) == policy_name and str(row.get("timing")) == "ON_TIME"
    ]
    return {
        "kind": "prospective",
        "separate_from_retrospective": True,
        "policy_name": policy_name,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "eligible_predictions": sample["eligible_predictions"],
        "completed_comparison_matches": sample["comparison_matches"],
        "pending": sample["pending"],
        "excluded": sample["excluded"],
        "per_model": per_model,
        "comparison_on_identical_fixtures": comparison,
        "per_league": leagues,
        "lead_time_hours": _distribution(lead_hours),
        "superiority": {
            "established": False,
            "statement": "A prospective sample does not establish that one model is superior to the other.",
        },
        "outcomes": outcomes,
    }


def _metrics(rows: list[dict[str, Any]], outcomes: dict[str, dict[str, Any]]) -> dict[str, Any]:
    if not rows:
        return {"matches": 0, "log_loss": None, "brier_score": None, "accuracy": None}
    predictions = []
    labels = []
    for row in rows:
        outcome = outcomes[str(row["match_id"])]
        if outcome.get("result") is None:
            continue
        probabilities = validate_outcome_probabilities(float(row["home_win"]), float(row["draw"]), float(row["away_win"]))
        predictions.append(
            MatchPrediction(
                match_id=str(row["match_id"]),
                model=str(row["model_name"]),
                model_version=str(row.get("model_version") or ""),
                probabilities=probabilities,
            )
        )
        labels.append(str(outcome["result"]))
    if not predictions:
        return {"matches": 0, "log_loss": None, "brier_score": None, "accuracy": None}
    series = pd.Series(labels)
    loss = multiclass_log_loss(predictions, series)
    return {
        "matches": int(loss["matches"]),
        "log_loss": loss["log_loss"],
        "brier_score": multiclass_brier_score(predictions, series),
        "accuracy": accuracy(predictions, series),
        "per_class": per_class_metrics(predictions, series),
        "confusion_matrix": confusion_matrix(predictions, series),
        "calibration": _calibration(predictions, series, class_index=0),
    }


def _by_league(comparison: dict[str, dict[str, dict[str, Any]]]) -> dict[str, Any]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for models in comparison.values():
        league = str(models["xgboost_c"].get("competition_name") or "unknown")
        grouped[league].append(models["xgboost_c"])
    return {league: {"matches": len(rows)} for league, rows in sorted(grouped.items())}


def _distribution(values: list[float]) -> dict[str, float | int | None]:
    if not values:
        return {"count": 0, "min": None, "max": None, "mean": None}
    return {
        "count": len(values),
        "min": min(values),
        "max": max(values),
        "mean": sum(values) / len(values),
    }


def _calibration(predictions: list[MatchPrediction], results: pd.Series, *, class_index: int) -> list[dict[str, float | int]]:
    bins: list[dict[str, float | int]] = []
    probabilities = [item.probabilities.as_array()[class_index] for item in predictions]
    labels = [1.0 if str(label) == "H" else 0.0 for label in results.astype(str)]
    for start in range(10):
        low = start / 10
        high = (start + 1) / 10
        chosen = [
            (probability, label)
            for probability, label in zip(probabilities, labels, strict=True)
            if (probability >= low and probability < high) or (start == 9 and probability == 1)
        ]
        if not chosen:
            continue
        bins.append(
            {
                "lower": low,
                "upper": high,
                "count": len(chosen),
                "mean_predicted": sum(item[0] for item in chosen) / len(chosen),
                "observed_rate": sum(item[1] for item in chosen) / len(chosen),
            }
        )
    return bins
