"""Pure rules for the immutable prospective ledger."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, ROUND_HALF_UP


class LedgerError(ValueError):
    pass


@dataclass(frozen=True)
class ExistingPrediction:
    prediction_id: str
    policy_name: str
    scheduled_kickoff: datetime
    record_status: str


@dataclass(frozen=True)
class StoragePlan:
    action: str
    supersede_ids: tuple[str, ...] = ()
    reason: str = ""


def plan_storage(
    existing: list[ExistingPrediction],
    *,
    policy_name: str,
    scheduled_kickoff: datetime,
) -> StoragePlan:
    """Insert a new row when the kickoff changed. Never rewrite probabilities."""
    for row in existing:
        if row.policy_name == policy_name and row.scheduled_kickoff == scheduled_kickoff:
            return StoragePlan("duplicate", reason="An identical prospective row already exists.")
    supersede = tuple(
        row.prediction_id
        for row in existing
        if row.policy_name == policy_name and row.record_status == "ACTIVE" and row.scheduled_kickoff != scheduled_kickoff
    )
    return StoragePlan("insert", supersede_ids=supersede, reason="insert")


def normalize_probabilities(home: float, draw: float, away: float) -> tuple[str, str, str]:
    values = [Decimal(str(home)), Decimal(str(draw)), Decimal(str(away))]
    if any(value < 0 or value > 1 for value in values):
        raise LedgerError("probability is outside [0, 1]")
    total = sum(values, Decimal("0"))
    if total <= 0:
        raise LedgerError("probabilities do not form a distribution")
    scaled = [value / total for value in values]
    quantum = Decimal("0.00000001")
    quantized = [value.quantize(quantum, rounding=ROUND_HALF_UP) for value in scaled]
    drift = Decimal("1.00000000") - sum(quantized, Decimal("0"))
    quantized[0] = (quantized[0] + drift).quantize(quantum)
    if any(value < 0 or value > 1 for value in quantized):
        raise LedgerError("normalized probability left [0, 1]")
    if sum(quantized, Decimal("0")) != Decimal("1.00000000"):
        raise LedgerError("normalized probabilities do not sum to 1")
    return tuple(format(value, "f") for value in quantized)  # type: ignore[return-value]


def classify_match_outcome(match: dict[str, object]) -> dict[str, object]:
    """Separate an evaluation label from the stored probabilities.

    A stored 0-0 is a result only when the match status is FINISHED.
    """
    status = str(match.get("status") or "UNKNOWN")
    home = match.get("home_goals")
    away = match.get("away_goals")
    semantics = match.get("score_semantics")
    if status in {"CANCELLED", "ABANDONED", "POSTPONED"}:
        return {"eligible": False, "exclusion_reason": status.lower(), "result": None}
    if status != "FINISHED":
        return {"eligible": False, "exclusion_reason": "not_finished", "result": None}
    if home is None or away is None:
        return {"eligible": False, "exclusion_reason": "missing_result", "result": None}
    if semantics not in {None, "REGULATION"}:
        return {"eligible": False, "exclusion_reason": "non_regulation_score", "result": None}
    home_goals = int(home)
    away_goals = int(away)
    if home_goals < 0 or away_goals < 0:
        return {"eligible": False, "exclusion_reason": "invalid_score", "result": None}
    if home_goals > away_goals:
        result = "H"
    elif home_goals < away_goals:
        result = "A"
    else:
        result = "D"
    return {"eligible": True, "exclusion_reason": None, "result": result}


def aligned_model_sample(
    rows: list[dict[str, object]],
    outcomes: dict[str, dict[str, object]],
    *,
    policy_name: str,
) -> dict[str, object]:
    """Keep prospective on-time rows for one policy and require both models."""
    eligible_ids = {match_id for match_id, outcome in outcomes.items() if outcome.get("eligible") is True}
    per_model: dict[str, list[dict[str, object]]] = {"xgboost_c": [], "elo": []}
    excluded = {"not_prospective": 0, "other_policy": 0, "not_active": 0, "late": 0, "pending_or_invalid": 0}
    excluded_by_policy: dict[str, int] = {}
    by_match: dict[str, dict[str, dict[str, object]]] = {}
    ambiguous: set[str] = set()
    for row in rows:
        if str(row.get("origin")) != "PROSPECTIVE":
            excluded["not_prospective"] += 1
            raise LedgerError("retrospective row cannot enter the prospective sample")
        if str(row.get("policy_name")) != policy_name:
            excluded["other_policy"] += 1
            other = str(row.get("policy_name") or "unknown")
            excluded_by_policy[other] = excluded_by_policy.get(other, 0) + 1
            continue
        if str(row.get("record_status")) != "ACTIVE":
            excluded["not_active"] += 1
            continue
        if str(row.get("timing")) != "ON_TIME":
            excluded["late"] += 1
            continue
        match_id = str(row["match_id"])
        model = str(row["model_name"])
        if match_id not in eligible_ids:
            excluded["pending_or_invalid"] += 1
            continue
        if model in per_model:
            per_model[model].append(row)
        current = by_match.setdefault(match_id, {})
        if model in current:
            ambiguous.add(match_id)
            continue
        current[model] = row
    both = {
        match_id: models
        for match_id, models in by_match.items()
        if match_id not in ambiguous and "xgboost_c" in models and "elo" in models
    }
    return {
        "policy_name": policy_name,
        "eligible_predictions": {name: len(items) for name, items in per_model.items()},
        "comparison_matches": len(both),
        "comparison": both,
        "per_model": per_model,
        "excluded": excluded,
        "excluded_by_policy": excluded_by_policy,
        "ambiguous_model_versions": len(ambiguous),
        "pending": sum(1 for outcome in outcomes.values() if outcome.get("exclusion_reason") == "not_finished"),
        "sample_establishes_superiority": False,
    }
