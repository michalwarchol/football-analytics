"""Readable skip categories for the manual horizon.

The original reason code stays on the row so older reports keep their keys.
A category explains the same exclusion without turning it into a failure.
"""

from __future__ import annotations


def skip_category(reason: str) -> str:
    """Map a stored skip reason onto a stable category."""
    normalized = reason.strip().lower()
    if normalized in {"beyond_horizon", "before_window", "too_early"}:
        return "too_early"
    if normalized in {"inside_minimum_lead", "after_cutoff", "too_close_to_kickoff"}:
        return "too_close_to_kickoff"
    if normalized in {"duplicate", "already_predicted"}:
        return "already_predicted"
    if normalized.startswith("status_") or normalized in {"postponed", "cancelled", "abandoned", "invalid_fixture_status"}:
        return "invalid_fixture_status"
    if normalized in {"outside_target_competitions", "unsupported_competition", "no_current_season_leagues"}:
        return "unsupported_competition"
    if normalized in {"kickoff_not_instant", "missing_kickoff", "after_kickoff"}:
        return "missing_kickoff" if normalized != "after_kickoff" else "invalid_fixture_status"
    if normalized in {"missing", "missing_required_features"} or "feature" in normalized:
        return "missing_required_features"
    if normalized in {"stale", "stale_data"}:
        return "stale_data"
    if normalized in {"model_artifact_unavailable", "missing_model_artifacts"} or "artifact" in normalized:
        return "model_artifact_unavailable"
    if normalized in {"blocked"}:
        return "other_validation_failure"
    return "other_validation_failure"


def category_counts(rows: list[object], *, duplicates: int = 0) -> dict[str, int]:
    counts: dict[str, int] = {}
    for row in rows:
        if isinstance(row, dict):
            category = row.get("category")
            reason = row.get("reason")
            label = str(category or skip_category(str(reason or "other")))
        else:
            label = skip_category(str(row))
        counts[label] = counts.get(label, 0) + 1
    if duplicates:
        counts["already_predicted"] = counts.get("already_predicted", 0) + int(duplicates)
    return counts
