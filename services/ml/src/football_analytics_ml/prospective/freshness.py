"""Data-freshness labels for one prospective feature row."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta


@dataclass(frozen=True)
class FreshnessDecision:
    status: str
    warnings: list[str] = field(default_factory=list)
    blocked: bool = False


def assess_freshness(
    *,
    kickoff_precision: str,
    unverified_history: bool,
    unknown_publication: bool,
    missing_history: bool,
    schema_error: str | None,
    latest_target_fetch: datetime | None,
    created_at: datetime,
    stale_fetch_hours: float,
    block_on_unverified_history: bool,
) -> FreshnessDecision:
    warnings: list[str] = []
    if kickoff_precision != "INSTANT":
        return FreshnessDecision("BLOCKED", ["Kickoff is not a verified UTC instant."], True)
    if schema_error:
        return FreshnessDecision("BLOCKED", [schema_error], True)
    if unverified_history:
        warnings.append(
            "At least one prior result has no MatchObservation. "
            "Its availability is the historical delay assumption, not a recorded publication time."
        )
        if block_on_unverified_history:
            return FreshnessDecision("BLOCKED", warnings, True)
    if unknown_publication:
        warnings.append("A used observation has no provider publication timestamp. fetchedAt was not copied into publishedAt.")
    if latest_target_fetch is not None and latest_target_fetch < created_at - timedelta(hours=stale_fetch_hours):
        warnings.append("The fixture observation is older than the configured stale window.")
        if unverified_history:
            return FreshnessDecision("UNVERIFIED", warnings, False)
        return FreshnessDecision("STALE", warnings, False)
    if missing_history:
        warnings.append("One or both teams have no eligible prior match. Missing features stay null.")
        if unverified_history:
            return FreshnessDecision("UNVERIFIED", warnings, False)
        return FreshnessDecision("MISSING", warnings, False)
    if unverified_history or unknown_publication:
        return FreshnessDecision("UNVERIFIED", warnings, False)
    return FreshnessDecision("FRESH", warnings, False)
