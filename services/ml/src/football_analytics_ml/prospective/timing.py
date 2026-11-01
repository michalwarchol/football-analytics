"""Lead-time labels for a prediction created at a real clock time."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta


@dataclass(frozen=True)
class TimingDecision:
    action: str
    reason: str
    timing: str | None
    policy_name: str | None
    lead_hours: float | None
    cutoff: datetime | None
    actual_lead_hours: float | None


def classify_prediction_time(
    *,
    kickoff: datetime,
    created_at: datetime,
    lead_hours: float,
    early_window_hours: float,
    allow_early: bool,
    allow_late: bool,
) -> TimingDecision:
    """Decide whether a clock time can be stored for a lead-time policy.

    Creation time is never moved earlier. A prediction after kickoff is not
    prospective. A prediction after the lead-time cutoff is late only when the
    caller asks for that separate policy.
    """
    if kickoff.tzinfo is None or created_at.tzinfo is None:
        raise ValueError("kickoff and created_at must be timezone-aware")
    if lead_hours <= 0:
        raise ValueError("lead_hours must be positive")
    if created_at >= kickoff:
        return TimingDecision("skip", "after_kickoff", None, None, None, None, None)
    actual = (kickoff - created_at).total_seconds() / 3600
    policy_cutoff = kickoff - timedelta(hours=lead_hours)
    window_start = policy_cutoff - timedelta(hours=early_window_hours)
    policy = _policy_name(lead_hours)
    if window_start <= created_at <= policy_cutoff:
        return TimingDecision(
            "store",
            "on_time",
            "ON_TIME",
            policy,
            lead_hours,
            min(created_at, policy_cutoff),
            actual,
        )
    if created_at < window_start:
        if not allow_early:
            return TimingDecision("skip", "before_window", None, None, None, None, actual)
        return TimingDecision(
            "store",
            "early",
            "ON_TIME",
            f"{policy}-early",
            lead_hours,
            created_at,
            actual,
        )
    if not allow_late:
        return TimingDecision("skip", "after_cutoff", None, None, None, None, actual)
    return TimingDecision(
        "store",
        "late",
        "LATE",
        f"{policy}-late",
        lead_hours,
        created_at,
        actual,
    )


def authentic_created_at(requested: datetime | None, now: datetime, *, tolerance_seconds: float = 5) -> datetime:
    """Reject a backdated or future creation timestamp."""
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware")
    if requested is None:
        return now
    if requested.tzinfo is None:
        raise ValueError("created_at must be timezone-aware")
    if requested < now - timedelta(seconds=tolerance_seconds):
        raise ValueError("refusing to backdate a prospective prediction")
    if requested > now + timedelta(seconds=30):
        raise ValueError("refusing a future prediction timestamp")
    return requested


def _policy_name(lead_hours: float) -> str:
    if float(lead_hours).is_integer():
        return f"lead-{int(lead_hours)}h"
    return f"lead-{lead_hours}h"
