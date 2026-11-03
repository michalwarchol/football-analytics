"""Compare model versions on the same prospective fixtures.

A pair is strictly comparable only when the policy, timing, and feature
snapshot match. A short sample does not establish superiority.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import numpy as np

from football_analytics_ml.prospective.per_match import score_prediction

PAIRS = (
    ("xgboost_c", "1.0.0", "xgboost_c", "1.1.0"),
    ("elo", "1.0.0", "elo", "1.1.0"),
    ("xgboost_c", "1.1.0", "elo", "1.1.0"),
)
MINIMUM_INTERVAL_MATCHES = 30


def build_shadow_comparison(
    predictions: list[dict[str, Any]],
    matches: list[dict[str, Any]],
    *,
    policy_name: str,
    tolerance_seconds: float = 120,
    now: datetime | None = None,
) -> dict[str, Any]:
    outcomes = {str(match["match_id"]): _outcome(match) for match in matches}
    grouped = _active_rows(predictions, policy_name)
    pair_reports = []
    for left_name, left_version, right_name, right_version in PAIRS:
        pair_reports.append(
            _pair(
                grouped,
                outcomes,
                left_name=left_name,
                left_version=left_version,
                right_name=right_name,
                right_version=right_version,
                tolerance_seconds=tolerance_seconds,
            )
        )
    completed = sum(int(item["completed_matches"]) for item in pair_reports)
    return {
        "kind": "shadow_comparison",
        "generated_at": (now or datetime.now(timezone.utc)).isoformat(),
        "policy_name": policy_name,
        "prediction_roles": ["PRIMARY", "SHADOW"],
        "prospective_sample_size": len(grouped),
        "completed_fixtures": completed,
        "pending_fixtures": sum(int(item["pending_matches"]) for item in pair_reports),
        "pairs": pair_reports,
        "superiority_established": False,
        "automatic_promotion": False,
        "warnings": [
            "Five or ten completed matches do not establish that one version is better.",
            "Pairs with different feature snapshots are reported separately and are not strictly comparable.",
            "Metrics are null when no completed pair exists.",
        ],
        "missing_model_comparisons": [
            item["label"] for item in pair_reports if item["completed_matches"] == 0
        ],
    }


def _pair(
    grouped: dict[str, list[dict[str, Any]]],
    outcomes: dict[str, dict[str, Any]],
    *,
    left_name: str,
    left_version: str,
    right_name: str,
    right_version: str,
    tolerance_seconds: float,
) -> dict[str, Any]:
    strict_losses: list[tuple[float, float]] = []
    limited = 0
    pending = 0
    by_league: dict[str, list[tuple[float, float]]] = {}
    by_lead: dict[str, list[tuple[float, float]]] = {}
    calibration = {"H": [0, 0.0], "D": [0, 0.0], "A": [0, 0.0]}
    correct = [0, 0]
    for rows in grouped.values():
        left = _find(rows, left_name, left_version)
        right = _find(rows, right_name, right_version)
        if left is None or right is None:
            continue
        outcome = outcomes.get(str(left["match_id"]))
        if outcome is None or not outcome.get("eligible"):
            pending += 1
            continue
        comparable, reason = _comparable(left, right, tolerance_seconds)
        if not comparable:
            if reason == "different_feature_snapshot":
                limited += 1
            continue
        label = str(outcome["result"])
        left_score = score_prediction(float(left["home_win"]), float(left["draw"]), float(left["away_win"]), label)
        right_score = score_prediction(float(right["home_win"]), float(right["draw"]), float(right["away_win"]), label)
        pair = (float(left_score["log_loss"]), float(right_score["log_loss"]))
        strict_losses.append((pair[0], pair[1], float(left_score["brier_score"]), float(right_score["brier_score"])))  # type: ignore[arg-type]
        league = str(left.get("competition_name") or "unknown")
        by_league.setdefault(league, []).append((pair[0], pair[1]))
        lead = _lead_group(left.get("actual_lead_hours"))
        if lead:
            by_lead.setdefault(lead, []).append((pair[0], pair[1]))
        correct[0] += int(bool(left_score["correct"]))
        correct[1] += int(bool(right_score["correct"]))
        for name, row in ((left_name, left), (right_name, right)):
            del name
            for index, outcome_name in enumerate(("H", "D", "A")):
                probability = (float(row["home_win"]), float(row["draw"]), float(row["away_win"]))[index]
                calibration[outcome_name][0] += int(label == outcome_name)
                calibration[outcome_name][1] += probability
    count = len(strict_losses)
    return {
        "label": f"{left_name} {left_version} vs {right_name} {right_version}",
        "left": {"model": left_name, "version": left_version},
        "right": {"model": right_name, "version": right_version},
        "completed_matches": count,
        "pending_matches": pending,
        "limited_comparisons": limited,
        "strictly_comparable": count > 0 and limited == 0,
        "log_loss": _metric(strict_losses, 0, 1) if count else {"left": None, "right": None, "mean_paired_difference": None},
        "brier_score": _metric(strict_losses, 2, 3) if count else {"left": None, "right": None, "mean_paired_difference": None},
        "accuracy": {
            "left": None if count == 0 else correct[0] / count,
            "right": None if count == 0 else correct[1] / count,
        },
        "uncertainty": _uncertainty([item[1] - item[0] for item in strict_losses]),  # type: ignore[index]
        "per_league": {league: {"matches": len(items)} for league, items in sorted(by_league.items())},
        "by_lead_time": {name: {"matches": len(items)} for name, items in sorted(by_lead.items())},
        "calibration_counts": {
            name: {"outcomes": values[0], "probability_sum": values[1]} for name, values in calibration.items()
        },
        "superiority_established": False,
    }


def _active_rows(predictions: list[dict[str, Any]], policy_name: str) -> dict[str, list[dict[str, Any]]]:
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in predictions:
        if str(row.get("origin") or "PROSPECTIVE") != "PROSPECTIVE":
            continue
        if str(row.get("policy_name")) != policy_name:
            continue
        if str(row.get("record_status")) != "ACTIVE" or str(row.get("timing")) != "ON_TIME":
            continue
        grouped.setdefault(str(row["match_id"]), []).append(row)
    return grouped


def _find(rows: list[dict[str, Any]], name: str, version: str) -> dict[str, Any] | None:
    found = [row for row in rows if str(row.get("model_name")) == name and str(row.get("model_version")) == version]
    if len(found) != 1:
        return None
    return found[0]


def _comparable(left: dict[str, Any], right: dict[str, Any], tolerance_seconds: float) -> tuple[bool, str]:
    left_time = left.get("created_at")
    right_time = right.get("created_at")
    if isinstance(left_time, datetime) and isinstance(right_time, datetime):
        if abs((left_time - right_time).total_seconds()) > tolerance_seconds:
            return False, "different_timestamp"
    left_snapshot = left.get("feature_snapshot_fingerprint")
    right_snapshot = right.get("feature_snapshot_fingerprint")
    if left_snapshot and right_snapshot and left_snapshot != right_snapshot:
        return False, "different_feature_snapshot"
    return True, "comparable"


def _metric(rows: list[tuple[float, float, float, float]], left_index: int, right_index: int) -> dict[str, float | None]:
    left = [row[left_index] for row in rows]
    right = [row[right_index] for row in rows]
    difference = [item_right - item_left for item_left, item_right in zip(left, right, strict=True)]
    return {
        "left": float(np.mean(left)),
        "right": float(np.mean(right)),
        "mean_paired_difference": float(np.mean(difference)),
    }


def _uncertainty(differences: list[float]) -> dict[str, Any]:
    if len(differences) < MINIMUM_INTERVAL_MATCHES:
        return {
            "status": "unavailable",
            "reason": f"At least {MINIMUM_INTERVAL_MATCHES} strictly comparable completed matches are required.",
            "low": None,
            "high": None,
        }
    values = np.sort(np.asarray(differences, dtype=float))
    low = float(np.quantile(values, 0.025))
    high = float(np.quantile(values, 0.975))
    return {
        "status": "descriptive_interval",
        "reason": "This interval describes the observed paired differences. It does not by itself promote a model.",
        "low": low,
        "high": high,
    }


def _lead_group(value: object) -> str | None:
    try:
        hours = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if hours < 6 or hours > 48:
        return None
    if hours < 12:
        return "6-12h"
    if hours < 24:
        return "12-24h"
    if hours < 36:
        return "24-36h"
    return "36-48h"


def _outcome(match: dict[str, Any]) -> dict[str, Any]:
    from football_analytics_ml.prospective.ledger import classify_match_outcome

    classified = classify_match_outcome(match)
    return {**classified, "match_id": match.get("match_id")}
