"""Apply recorded observation times before feature generation."""

from __future__ import annotations

from datetime import datetime

from football_analytics_ml.data.schemas import MatchRecord


def result_observation_index(rows: list[dict[str, object]]) -> dict[str, datetime]:
    """Earliest time a finished score was stored for each match."""
    found: dict[str, datetime] = {}
    for row in rows:
        if str(row.get("status")) != "FINISHED":
            continue
        if row.get("home_goals") is None or row.get("away_goals") is None:
            continue
        observed = row.get("first_observed_at")
        if not isinstance(observed, datetime):
            continue
        match_id = str(row["match_id"])
        current = found.get(match_id)
        if current is None or observed < current:
            found[match_id] = observed
    return found


def filter_sources_for_cutoff(
    matches: list[MatchRecord],
    result_observed_at: dict[str, datetime],
    *,
    target_id: str,
    cutoff: datetime,
) -> tuple[list[MatchRecord], list[str], list[str]]:
    """Drop results first observed at or after the cutoff.

    Matches with no observation stay in the list. Callers must label that
    history as unverified. The target fixture itself is always kept.
    """
    kept: list[MatchRecord] = []
    unverified: list[str] = []
    excluded: list[str] = []
    for match in matches:
        if match.match_id == target_id or match.status != "FINISHED":
            kept.append(match)
            continue
        observed = result_observed_at.get(match.match_id)
        if observed is None:
            kept.append(match)
            unverified.append(match.match_id)
            continue
        if observed < cutoff:
            kept.append(match)
            continue
        excluded.append(match.match_id)
    return kept, unverified, excluded
