"""Team snapshots that can be proved to have been published before a cutoff.

``asOf`` is the instant the numbers describe. It is not a publication time.
``fetchedAt`` is when this application stored the row. Neither field makes a
snapshot usable. ``UNKNOWN`` and ``RECONSTRUCTED`` rows stay unused.
"""

from collections.abc import Sequence
from datetime import datetime

from football_analytics_ml.data.schemas import TeamSnapshotRecord


def snapshot_usable(snapshot: TeamSnapshotRecord, cutoff: datetime) -> bool:
    if cutoff.tzinfo is None:
        raise ValueError("cutoff must be timezone-aware")
    if snapshot.availability != "PUBLISHED" or snapshot.published_at is None:
        return False
    return snapshot.published_at < cutoff and snapshot.as_of < cutoff


def published_numeric(
    snapshots: Sequence[TeamSnapshotRecord],
    team_id: str,
    cutoff: datetime,
    key: str,
) -> float | None:
    """Latest published numeric value for ``key``, or null when none qualifies."""
    candidates: list[TeamSnapshotRecord] = []
    for snapshot in snapshots:
        if snapshot.team_id != team_id or not snapshot_usable(snapshot, cutoff):
            continue
        raw = snapshot.statistics.get(key)
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            continue
        candidates.append(snapshot)
    if not candidates:
        return None
    chosen = max(candidates, key=lambda snapshot: (snapshot.published_at, snapshot.as_of, snapshot.snapshot_id))
    value = chosen.statistics[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def classify_snapshot(snapshot: TeamSnapshotRecord) -> str:
    """Coarse provenance class used by the quality report. Not a usability decision."""
    if snapshot.availability == "UNKNOWN":
        return "unknown_availability"
    if snapshot.availability == "RECONSTRUCTED":
        return "reconstructed"
    if snapshot.availability != "PUBLISHED":
        return "unsupported_availability"
    if snapshot.published_at is None:
        return "missing_published_at"
    return "published"
