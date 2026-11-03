"""Data-freshness labels for one prospective feature row.

Historical provenance and current-season freshness are separate. A missing
publication time on an old result does not describe the latest current-season
fetch, and a later fetch is not copied back into that publication time.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta


@dataclass(frozen=True)
class FreshnessDecision:
    status: str
    warnings: list[str] = field(default_factory=list)
    blocked: bool = False
    historical_provenance: str = "UNKNOWN"
    current_fixture_freshness: str = "UNKNOWN"
    recent_result_freshness: str = "UNKNOWN"
    feature_coverage: str = "UNKNOWN"
    prediction_readiness: str = "UNKNOWN"

    def as_dict(self) -> dict[str, object]:
        return {
            "status": self.status,
            "blocked": self.blocked,
            "warnings": list(self.warnings),
            "historical_provenance": self.historical_provenance,
            "current_fixture_freshness": self.current_fixture_freshness,
            "recent_result_freshness": self.recent_result_freshness,
            "feature_coverage": self.feature_coverage,
            "prediction_readiness": self.prediction_readiness,
        }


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
    latest_recent_result_fetch: datetime | None = None,
    null_feature_count: int = 0,
    block_on_post_cutoff_observation: bool = False,
) -> FreshnessDecision:
    warnings: list[str] = []
    historical = "UNVERIFIED" if unverified_history or unknown_publication else "RECORDED"
    fixture = _fixture_freshness(latest_target_fetch, created_at, stale_fetch_hours)
    recent = _recent_result_freshness(latest_recent_result_fetch, created_at, stale_fetch_hours)
    if missing_history:
        coverage = "MISSING"
    elif null_feature_count > 0:
        coverage = "PARTIAL"
    else:
        coverage = "COMPLETE"
    post_cutoff = fixture == "OBSERVED_AFTER_PREDICTION" or recent == "OBSERVED_AFTER_PREDICTION"

    def finish(status: str, blocked: bool) -> FreshnessDecision:
        readiness = "BLOCKED" if blocked else ("READY" if status == "FRESH" and coverage == "COMPLETE" and not post_cutoff else "DEGRADED")
        return FreshnessDecision(status, warnings, blocked, historical, fixture, recent, coverage, readiness)

    if kickoff_precision != "INSTANT":
        warnings.append("Kickoff is not a verified UTC instant.")
        return finish("BLOCKED", True)
    if schema_error:
        warnings.append(schema_error)
        return finish("BLOCKED", True)
    if post_cutoff:
        warnings.append(
            "An observation used for this row was fetched after the prediction timestamp. "
            "fetchedAt was not copied into publishedAt, and the prediction is not treated as fully trusted."
        )
        if block_on_post_cutoff_observation:
            return finish("BLOCKED", True)
    if unverified_history:
        warnings.append(
            "At least one prior result has no MatchObservation. "
            "Its availability is the historical delay assumption, not a recorded publication time."
        )
        if block_on_unverified_history:
            return finish("BLOCKED", True)
    if unknown_publication:
        warnings.append("A used observation has no provider publication timestamp. fetchedAt was not copied into publishedAt.")
    if latest_target_fetch is not None and latest_target_fetch < created_at - timedelta(hours=stale_fetch_hours):
        warnings.append("The fixture observation is older than the configured stale window.")
        if unverified_history:
            return finish("UNVERIFIED", False)
        return finish("STALE", False)
    if missing_history:
        warnings.append("One or both teams have no eligible prior match. Missing features stay null.")
        if unverified_history:
            return finish("UNVERIFIED", False)
        return finish("MISSING", False)
    if unverified_history or unknown_publication or post_cutoff:
        return finish("UNVERIFIED", False)
    return finish("FRESH", False)


def _fixture_freshness(fetched_at: datetime | None, created_at: datetime, stale_fetch_hours: float) -> str:
    if fetched_at is None:
        return "MISSING"
    if fetched_at > created_at:
        return "OBSERVED_AFTER_PREDICTION"
    if fetched_at < created_at - timedelta(hours=stale_fetch_hours):
        return "STALE"
    return "FRESH"


def _recent_result_freshness(fetched_at: datetime | None, created_at: datetime, stale_fetch_hours: float) -> str:
    if fetched_at is None:
        return "MISSING"
    if fetched_at > created_at:
        return "OBSERVED_AFTER_PREDICTION"
    if fetched_at < created_at - timedelta(hours=stale_fetch_hours):
        return "STALE"
    return "FRESH"
