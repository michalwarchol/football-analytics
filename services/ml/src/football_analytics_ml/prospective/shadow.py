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
    tolerance_seconds: float | None = 120,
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
    completed_ids: set[str] = set()
    pending_ids: set[str] = set()
    excluded_ids: set[str] = set()
    for match_id in grouped:
        outcome = outcomes.get(match_id)
        if outcome is not None and outcome.get("eligible"):
            completed_ids.add(match_id)
        elif outcome is None or outcome.get("exclusion_reason") == "not_finished":
            pending_ids.add(match_id)
        else:
            excluded_ids.add(match_id)
    model_prediction_count = sum(len(rows) for rows in grouped.values())
    return {
        "kind": "shadow_comparison",
        "generated_at": (now or datetime.now(timezone.utc)).isoformat(),
        "policy_name": policy_name,
        "prediction_roles": ["PRIMARY", "SHADOW"],
        "prospective_sample_size": len(grouped),
        "completed_fixtures": len(completed_ids),
        "pending_fixtures": len(pending_ids),
        "excluded_fixtures": len(excluded_ids),
        "comparison_pair_count": len(pair_reports),
        "evaluated_pair_count": sum(1 for item in pair_reports if int(item["completed_matches"]) > 0),
        "model_prediction_count": model_prediction_count,
        "count_units": {
            "prospective_sample_size": "unique_fixtures",
            "completed_fixtures": "unique_fixtures_with_an_eligible_outcome",
            "pending_fixtures": "unique_fixtures_without_a_finished_outcome",
            "excluded_fixtures": "unique_fixtures_cancelled_abandoned_or_otherwise_ineligible",
            "comparison_pair_count": "configured_model_pairs",
            "evaluated_pair_count": "configured_pairs_with_at_least_one_strict_completed_match",
            "model_prediction_count": "prediction_rows",
            "pair_completed_matches": "strictly_comparable_completed_fixtures_for_that_pair",
            "pair_pending_matches": "fixtures_in_that_pair_without_a_finished_outcome",
        },
        "pairs": pair_reports,
        "superiority_established": False,
        "automatic_promotion": False,
        "warnings": [
            "Five or ten completed matches do not establish that one version is better.",
            "Fixture totals are unique matches. They are not summed across comparison pairs.",
            "A same-family pair with different feature snapshots is excluded from the strict log loss.",
            "A cross-family pair does not need identical feature vectors. That comparison is reported separately and is not strict.",
            "Metrics are null when no completed pair exists.",
        ],
        "missing_model_comparisons": [
            item["label"] for item in pair_reports if item["completed_matches"] == 0 and item["reported_matches"] == 0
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
    tolerance_seconds: float | None,
) -> dict[str, Any]:
    strict_losses: list[tuple[float, float, float, float]] = []
    reported_losses: list[tuple[float, float, float, float]] = []
    limited = 0
    pending = 0
    ineligible = 0
    incompatible_timestamps = 0
    by_league: dict[str, list[tuple[float, float]]] = {}
    by_lead: dict[str, list[tuple[float, float]]] = {}
    correct = [0, 0]
    same_family = left_name == right_name
    left_key = f"{left_name} {left_version}"
    right_key = f"{right_name} {right_version}"
    calibration = {left_key: _empty_calibration(), right_key: _empty_calibration()}
    for rows in grouped.values():
        left = _find(rows, left_name, left_version)
        right = _find(rows, right_name, right_version)
        if left is None or right is None:
            continue
        outcome = outcomes.get(str(left["match_id"]))
        if outcome is None or not outcome.get("eligible"):
            if outcome is None or outcome.get("exclusion_reason") == "not_finished":
                pending += 1
            else:
                ineligible += 1
            continue
        comparable, reason = _comparable(left, right, tolerance_seconds, same_family=same_family)
        if reason == "different_timestamp":
            incompatible_timestamps += 1
            continue
        if reason == "different_feature_snapshot":
            limited += 1
            continue
        label = str(outcome["result"])
        left_score = score_prediction(float(left["home_win"]), float(left["draw"]), float(left["away_win"]), label)
        right_score = score_prediction(float(right["home_win"]), float(right["draw"]), float(right["away_win"]), label)
        scored = (
            float(left_score["log_loss"]),
            float(right_score["log_loss"]),
            float(left_score["brier_score"]),
            float(right_score["brier_score"]),
        )
        if reason == "different_feature_snapshot_not_required":
            reported_losses.append(scored)
            continue
        strict_losses.append(scored)
        league = str(left.get("competition_name") or "unknown")
        by_league.setdefault(league, []).append((scored[0], scored[1]))
        lead = _lead_group(left.get("actual_lead_hours"))
        if lead:
            by_lead.setdefault(lead, []).append((scored[0], scored[1]))
        correct[0] += int(bool(left_score["correct"]))
        correct[1] += int(bool(right_score["correct"]))
        _add_calibration(calibration[left_key], left, label)
        _add_calibration(calibration[right_key], right, label)
    count = len(strict_losses)
    reported = len(reported_losses)
    return {
        "label": f"{left_name} {left_version} vs {right_name} {right_version}",
        "left": {"model": left_name, "version": left_version},
        "right": {"model": right_name, "version": right_version},
        "same_family": same_family,
        "completed_matches": count,
        "pending_matches": pending,
        "ineligible_matches": ineligible,
        "incompatible_timestamps": incompatible_timestamps,
        "limited_comparisons": limited,
        "cross_family_snapshot_differences": reported,
        "reported_matches": reported,
        "strictly_comparable": count > 0 and limited == 0 and reported == 0 and incompatible_timestamps == 0,
        "snapshot_requirement": "identical_feature_snapshot" if same_family else "not_required_for_a_reported_comparison",
        "log_loss": _metric(strict_losses, 0, 1) if count else {"left": None, "right": None, "mean_paired_difference": None},
        "brier_score": _metric(strict_losses, 2, 3) if count else {"left": None, "right": None, "mean_paired_difference": None},
        "reported_log_loss": _metric(reported_losses, 0, 1) if reported else {"left": None, "right": None, "mean_paired_difference": None},
        "reported_brier_score": _metric(reported_losses, 2, 3) if reported else {"left": None, "right": None, "mean_paired_difference": None},
        "accuracy": {
            "left": None if count == 0 else correct[0] / count,
            "right": None if count == 0 else correct[1] / count,
        },
        "uncertainty": _uncertainty([item[1] - item[0] for item in strict_losses]),
        "per_league": {league: {"matches": len(items)} for league, items in sorted(by_league.items())},
        "by_lead_time": {name: {"matches": len(items)} for name, items in sorted(by_lead.items())},
        "calibration_counts": _calibration_report(calibration, count),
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


def _comparable(
    left: dict[str, Any],
    right: dict[str, Any],
    tolerance_seconds: float | None,
    *,
    same_family: bool,
) -> tuple[bool, str]:
    left_time = left.get("created_at")
    right_time = right.get("created_at")
    if tolerance_seconds is not None and isinstance(left_time, datetime) and isinstance(right_time, datetime):
        if abs((left_time - right_time).total_seconds()) > tolerance_seconds:
            return False, "different_timestamp"
    left_snapshot = left.get("feature_snapshot_fingerprint")
    right_snapshot = right.get("feature_snapshot_fingerprint")
    if left_snapshot and right_snapshot and left_snapshot != right_snapshot:
        if same_family:
            return False, "different_feature_snapshot"
        return True, "different_feature_snapshot_not_required"
    return True, "comparable"


def _empty_calibration() -> dict[str, dict[str, float]]:
    return {name: {"outcomes": 0, "probability_sum": 0.0, "observations": 0} for name in ("H", "D", "A")}


def _add_calibration(bucket: dict[str, dict[str, float]], row: dict[str, Any], label: str) -> None:
    probabilities = (float(row["home_win"]), float(row["draw"]), float(row["away_win"]))
    for index, outcome_name in enumerate(("H", "D", "A")):
        bucket[outcome_name]["observations"] += 1
        bucket[outcome_name]["outcomes"] += int(label == outcome_name)
        bucket[outcome_name]["probability_sum"] += probabilities[index]


def _calibration_report(calibration: dict[str, dict[str, dict[str, float]]], strict_matches: int) -> dict[str, Any]:
    return {
        "unit": "per_model_observation",
        "sample": "strictly_comparable_completed_fixtures",
        "denominator": (
            "For each model version, observations is the number of strictly comparable completed fixtures "
            "in this pair. Class outcome counts partition those observations. Probability sums belong to "
            "that model version only. They are not added across the two sides of the pair and they are "
            "not multiplied by the number of comparison pairs. The strict fixture denominator for this pair "
            f"is {strict_matches}."
        ),
        "by_model_version": calibration,
    }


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
