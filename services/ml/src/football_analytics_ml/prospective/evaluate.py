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
from football_analytics_ml.prospective.per_match import accuracy as row_accuracy
from football_analytics_ml.prospective.per_match import mean_metric, score_prediction
from football_analytics_ml.prospective.shadow import build_shadow_comparison
from football_analytics_ml.prospective.timing import lead_time_group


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
    tolerance = 120.0 if policy_name == "manual-daily-v1" else None
    comparison_map, incompatible_timestamps = _compatible_comparison(sample["comparison"], tolerance)
    sample = {**sample, "comparison": comparison_map, "comparison_matches": len(comparison_map)}
    per_model = {}
    per_model_version = {}
    for name, rows in sample["per_model"].items():
        per_model[name] = _family_metrics(name, rows, outcomes, policy_name)
        for version, version_rows in _bucket_versions(rows).items():
            per_model_version[f"{name} {version}"] = {
                **_metrics(version_rows, outcomes),
                "model_name": name,
                "model_version": version,
                "policy_name": policy_name,
                "unit": "prediction_rows_with_eligible_outcomes",
            }
    version_comparisons = build_shadow_comparison(
        predictions,
        matches,
        policy_name=policy_name,
        tolerance_seconds=tolerance,
    )
    comparison_rows = {
        name: [models[name] for models in sample["comparison"].values()]
        for name in ("xgboost_c", "elo")
    }
    comparison = {name: _metrics(rows, outcomes) for name, rows in comparison_rows.items()}
    per_match = _per_match(sample["comparison"], outcomes)
    per_match_versions = _version_match_table(predictions, outcomes, policy_name)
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
        "excluded_by_policy": sample.get("excluded_by_policy", {}),
        "policy_selection": {
            "selected_policy": policy_name,
            "cli_default": "lead-24h",
            "operational_policy": "manual-daily-v1",
            "count_unit": "prediction_rows",
            "statement": (
                "Rows from another policy are excluded here. other_policy is not a model failure and it is not a fixture count. "
                "Pass --policy manual-daily-v1 to score the manual daily ledger."
            ),
        },
        "per_model": per_model,
        "per_model_version": per_model_version,
        "version_comparisons": version_comparisons,
        "comparison_on_identical_fixtures": comparison,
        "per_match": per_match,
        "per_match_versions": per_match_versions,
        "per_match_aggregate": aggregate_from_per_match(per_match),
        "per_league": leagues,
        "lead_time_hours": _distribution(lead_hours),
        "lead_time_groups": _lead_groups(predictions, policy_name),
        "comparison_exclusions": {
            "incompatible_timestamps": incompatible_timestamps,
            "ambiguous_model_versions": sample.get("ambiguous_model_versions", 0),
            "timestamp_tolerance_seconds": tolerance,
            "version_resolution": (
                "A family-level comparison requires exactly one active on-time version of each model. "
                "When more than one version is stored, that comparison stays empty and the versions are "
                "scored separately in per_model_version and version_comparisons. No version is selected implicitly."
            ),
        },
        "superiority": {
            "established": False,
            "statement": "A prospective sample does not establish that one model is superior to the other.",
        },
        "cross_policy": {
            "fair_comparison_claimed": False,
            "automatic_tuning": False,
            "statement": (
                "A comparison between policies is not fair unless the lead-time distribution and the evaluated "
                "fixtures are the same. This report does not make that claim and does not tune either model."
            ),
        },
        "outcomes": outcomes,
    }


def _family_metrics(
    name: str,
    rows: list[dict[str, Any]],
    outcomes: dict[str, dict[str, Any]],
    policy_name: str,
) -> dict[str, Any]:
    versions = sorted(_bucket_versions(rows))
    if len(versions) > 1:
        return {
            "matches": 0,
            "log_loss": None,
            "brier_score": None,
            "accuracy": None,
            "model_name": name,
            "model_version": None,
            "policy_name": policy_name,
            "ambiguous": True,
            "versions": versions,
            "reason": "Multiple model versions are present. Metrics are reported in per_model_version.",
        }
    metrics = _metrics(rows, outcomes)
    return {
        **metrics,
        "model_name": name,
        "model_version": versions[0] if versions else None,
        "policy_name": policy_name,
        "ambiguous": False,
        "versions": versions,
    }


def _bucket_versions(rows: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        grouped[str(row.get("model_version") or "")].append(row)
    return grouped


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


def _per_match(comparison: dict[str, dict[str, dict[str, Any]]], outcomes: dict[str, dict[str, Any]]) -> list[dict[str, Any]]:
    rows = []
    for match_id, models in sorted(comparison.items()):
        outcome = outcomes[match_id]
        label = outcome.get("result")
        if label is None:
            continue
        home_goals = outcome.get("home_goals")
        away_goals = outcome.get("away_goals")
        scored = {}
        for name, row in models.items():
            metrics = score_prediction(float(row["home_win"]), float(row["draw"]), float(row["away_win"]), str(label))
            scored[name] = {
                "model_version": row.get("model_version"),
                "probabilities": {
                    "H": float(row["home_win"]),
                    "D": float(row["draw"]),
                    "A": float(row["away_win"]),
                },
                "log_loss": metrics["log_loss"],
                "brier_score": metrics["brier_score"],
                "argmax": metrics["argmax"],
                "correct": metrics["correct"],
                "created_at": row.get("created_at"),
                "freshness": row.get("freshness_status"),
                "timing": row.get("timing"),
                "policy_name": row.get("policy_name"),
            }
        anchor = models.get("xgboost_c") or next(iter(models.values()))
        rows.append(
            {
                "match_id": match_id,
                "match_name": f"{anchor.get('home_team')} vs {anchor.get('away_team')}",
                "league": anchor.get("competition_name"),
                "kickoff": anchor.get("scheduled_kickoff") or anchor.get("kickoff_time"),
                "final_score": None if home_goals is None or away_goals is None else f"{home_goals}-{away_goals}",
                "actual_outcome": label,
                "models": scored,
            }
        )
    return rows


def _version_match_table(
    predictions: list[dict[str, Any]],
    outcomes: dict[str, dict[str, Any]],
    policy_name: str,
) -> list[dict[str, Any]]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in predictions:
        if str(row.get("origin") or "PROSPECTIVE") != "PROSPECTIVE":
            continue
        if str(row.get("policy_name")) != policy_name or str(row.get("record_status")) != "ACTIVE":
            continue
        if str(row.get("timing")) != "ON_TIME":
            continue
        match_id = str(row["match_id"])
        outcome = outcomes.get(match_id)
        if not outcome or outcome.get("eligible") is not True or outcome.get("result") is None:
            continue
        grouped[match_id].append(row)
    rows = []
    for match_id, models in sorted(grouped.items()):
        outcome = outcomes[match_id]
        label = str(outcome["result"])
        scored = {}
        for row in models:
            key = f"{row.get('model_name')} {row.get('model_version') or ''}".strip()
            metrics = score_prediction(float(row["home_win"]), float(row["draw"]), float(row["away_win"]), label)
            scored[key] = {
                "model_version": row.get("model_version"),
                "probabilities": {"H": float(row["home_win"]), "D": float(row["draw"]), "A": float(row["away_win"])},
                "log_loss": metrics["log_loss"],
                "brier_score": metrics["brier_score"],
                "argmax": metrics["argmax"],
                "correct": metrics["correct"],
                "created_at": row.get("created_at"),
                "freshness": row.get("freshness_status"),
                "timing": row.get("timing"),
                "policy_name": row.get("policy_name"),
            }
        anchor = models[0]
        home_goals = outcome.get("home_goals")
        away_goals = outcome.get("away_goals")
        rows.append(
            {
                "match_id": match_id,
                "match_name": f"{anchor.get('home_team')} vs {anchor.get('away_team')}",
                "league": anchor.get("competition_name"),
                "kickoff": anchor.get("scheduled_kickoff") or anchor.get("kickoff_time"),
                "final_score": None if home_goals is None or away_goals is None else f"{home_goals}-{away_goals}",
                "actual_outcome": label,
                "models": scored,
            }
        )
    return rows


def aggregate_from_per_match(rows: list[dict[str, Any]]) -> dict[str, Any]:
    names = sorted({name for row in rows for name in row["models"]})
    summary = {}
    for name in names:
        model_rows = [row["models"][name] for row in rows if name in row["models"]]
        summary[name] = {
            "matches": len(model_rows),
            "log_loss": mean_metric(model_rows, "log_loss"),
            "brier_score": mean_metric(model_rows, "brier_score"),
            "accuracy": row_accuracy(model_rows),
        }
    return summary


def _by_league(comparison: dict[str, dict[str, dict[str, Any]]]) -> dict[str, Any]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for models in comparison.values():
        league = str(models["xgboost_c"].get("competition_name") or "unknown")
        grouped[league].append(models["xgboost_c"])
    return {league: {"matches": len(rows)} for league, rows in sorted(grouped.items())}


def _compatible_comparison(
    comparison: dict[str, dict[str, dict[str, Any]]],
    tolerance_seconds: float | None,
) -> tuple[dict[str, dict[str, dict[str, Any]]], int]:
    if tolerance_seconds is None:
        return comparison, 0
    kept = {}
    excluded = 0
    for match_id, models in comparison.items():
        if _timestamps_compatible(models.get("xgboost_c"), models.get("elo"), tolerance_seconds):
            kept[match_id] = models
        else:
            excluded += 1
    return kept, excluded


def _timestamps_compatible(left: dict[str, Any] | None, right: dict[str, Any] | None, tolerance_seconds: float) -> bool:
    if not left or not right:
        return False
    first = _as_datetime(left.get("created_at"))
    second = _as_datetime(right.get("created_at"))
    if first is None or second is None:
        return False
    return abs((first - second).total_seconds()) <= tolerance_seconds


def _as_datetime(value: object) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value:
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)
    return None


def _lead_groups(predictions: list[dict[str, Any]], policy_name: str) -> dict[str, Any]:
    names = ("6-12h", "12-24h", "24-36h", "36-48h")
    counts = {name: {"predictions": 0, "fixtures": set()} for name in names}
    outside = 0
    for row in predictions:
        if str(row.get("policy_name")) != policy_name or str(row.get("timing")) != "ON_TIME":
            continue
        if str(row.get("record_status") or "ACTIVE") != "ACTIVE":
            continue
        raw = row.get("actual_lead_hours")
        if raw is None:
            outside += 1
            continue
        group = lead_time_group(float(raw))
        if group is None:
            outside += 1
            continue
        counts[group]["predictions"] += 1
        counts[group]["fixtures"].add(str(row.get("match_id")))
    return {
        **{name: {"predictions": body["predictions"], "fixtures": len(body["fixtures"])} for name, body in counts.items()},
        "outside_groups": outside,
    }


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
