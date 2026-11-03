"""Prediction-window states. A missed window is never rewritten as on time."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any


def classify_opportunity(
    *,
    kickoff: datetime,
    now: datetime,
    first_observed_at: datetime | None,
    predictions: list[dict[str, Any]],
    status: str,
    lead_hours: float = 24,
    early_window_hours: float = 3,
    policy_name: str = "lead-24h",
) -> str:
    if status in {"CANCELLED", "ABANDONED", "POSTPONED"}:
        return "EXCLUDED"
    window_end = kickoff - timedelta(hours=lead_hours)
    window_start = window_end - timedelta(hours=early_window_hours)
    covered = any(
        str(row.get("policy_name")) == policy_name
        and str(row.get("timing")) == "ON_TIME"
        and _same_instant(row.get("scheduled_kickoff"), kickoff)
        for row in predictions
    )
    if covered:
        return "COVERED"
    if now < window_start:
        return "NOT_YET_ELIGIBLE"
    if window_start <= now <= window_end:
        return "WINDOW_OPEN"
    if first_observed_at is None or first_observed_at > window_end:
        return "DISCOVERED_LATE"
    return "MISSED"


def classify_horizon_opportunity(
    *,
    kickoff: datetime,
    now: datetime,
    first_observed_at: datetime | None,
    predictions: list[dict[str, Any]],
    status: str,
    min_lead_hours: float = 6,
    max_lead_hours: float = 48,
    policy_name: str = "manual-daily-v1",
) -> str:
    """Wide manual horizon. A closed horizon is never rewritten as on time."""
    if status in {"CANCELLED", "ABANDONED", "POSTPONED"}:
        return "EXCLUDED"
    window_end = kickoff - timedelta(hours=min_lead_hours)
    window_start = kickoff - timedelta(hours=max_lead_hours)
    covered = any(
        str(row.get("policy_name")) == policy_name
        and str(row.get("timing")) == "ON_TIME"
        and _same_instant(row.get("scheduled_kickoff"), kickoff)
        for row in predictions
    )
    if covered:
        return "COVERED"
    if now < window_start:
        return "BEYOND_HORIZON"
    if window_start <= now <= window_end:
        return "ELIGIBLE"
    if now < kickoff:
        return "INSIDE_MINIMUM_LEAD"
    if first_observed_at is None or first_observed_at > window_end:
        return "DISCOVERED_LATE"
    return "MISSED"


def _same_instant(left: object, right: datetime) -> bool:
    if not isinstance(left, datetime):
        return False
    return left == right
