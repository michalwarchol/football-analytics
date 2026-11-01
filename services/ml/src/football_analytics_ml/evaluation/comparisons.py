"""Compare models on a shared set of matches.

Ranking uses validation log loss, then validation Brier score. Accuracy is
reported and is not the ranking key. Test metrics are attached for inspection
after selection; they are not used to order the models.
"""

from __future__ import annotations

from typing import Any

from football_analytics_ml.evaluation.metrics import evaluate_predictions
from football_analytics_ml.models.base import MatchPrediction


def common_match_ids(prediction_sets: dict[str, list[MatchPrediction]]) -> list[str]:
    if not prediction_sets:
        return []
    sets = [set(item.match_id for item in predictions) for predictions in prediction_sets.values()]
    shared = set.intersection(*sets) if sets else set()
    return sorted(shared)


def compare_models(
    validation: dict[str, list[MatchPrediction]],
    test: dict[str, list[MatchPrediction]] | None,
    frames: dict[str, Any],
) -> dict[str, Any]:
    shared_validation = common_match_ids(validation)
    rows: list[dict[str, Any]] = []
    for name, predictions in validation.items():
        shared_predictions = [item for item in predictions if item.match_id in set(shared_validation)]
        shared_predictions.sort(key=lambda item: shared_validation.index(item.match_id))
        frame = frames["validation"]
        shared_frame = frame.loc[frame["match_id"].astype(str).isin(shared_validation)].copy()
        scored = evaluate_predictions(shared_predictions, shared_frame) if shared_predictions else None
        own = evaluate_predictions(predictions, frame.loc[frame["match_id"].astype(str).isin([item.match_id for item in predictions])])
        row: dict[str, Any] = {
            "model": name,
            "validation_matches": own["matches"],
            "common_validation_matches": 0 if scored is None else scored["matches"],
            "validation_log_loss": None if scored is None else scored["log_loss"],
            "validation_brier_score": None if scored is None else scored["brier_score"],
            "validation_accuracy": None if scored is None else scored["accuracy"],
            "own_validation_log_loss": own["log_loss"],
            "own_validation_brier_score": own["brier_score"],
        }
        if test and name in test:
            test_frame = frames["test"]
            test_predictions = test[name]
            own_ids = [item.match_id for item in test_predictions]
            own_test = evaluate_predictions(test_predictions, test_frame.loc[test_frame["match_id"].astype(str).isin(own_ids)])
            row["test_matches"] = own_test["matches"]
            row["own_test_log_loss"] = own_test["log_loss"]
            row["own_test_brier_score"] = own_test["brier_score"]
        rows.append(row)
    shared_test = common_match_ids(test) if test else []
    shared_test_set = set(shared_test)
    for row in rows:
        if not test or row["model"] not in test or not shared_test:
            continue
        shared_predictions = [item for item in test[row["model"]] if item.match_id in shared_test_set]
        shared_predictions.sort(key=lambda item: shared_test.index(item.match_id))
        test_frame = frames["test"]
        shared_frame = test_frame.loc[test_frame["match_id"].astype(str).isin(shared_test_set)].copy()
        scored = evaluate_predictions(shared_predictions, shared_frame)
        row["common_test_matches"] = scored["matches"]
        row["test_log_loss"] = scored["log_loss"]
        row["test_brier_score"] = scored["brier_score"]
        row["test_accuracy"] = scored["accuracy"]
        row["test_matches"] = scored["matches"]
    ranked = sorted(
        rows,
        key=lambda item: (
            item["validation_log_loss"] is None,
            item["validation_log_loss"] if item["validation_log_loss"] is not None else 0,
            item["validation_brier_score"] if item["validation_brier_score"] is not None else 0,
        ),
    )
    for position, item in enumerate(ranked, start=1):
        item["validation_rank"] = position
    sample_note = None
    counts = {item["model"]: item["validation_matches"] for item in rows}
    if len(set(counts.values())) > 1:
        sample_note = "Models were scored on different validation samples. Ranks use the intersection."
    return {
        "ranking_metric": "validation multiclass log loss, then multiclass Brier score",
        "accuracy_used_for_ranking": False,
        "test_used_for_ranking": False,
        "common_validation_matches": len(shared_validation),
        "sample_note": sample_note,
        "models": ranked,
    }
