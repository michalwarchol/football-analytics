"""Explicit prospective workflow, locking, and failure records.

Nothing here calls FootyStats unless include_sync is set by the caller.
The scheduler stays off unless config says otherwise, and this module does not
enable it.
"""

from __future__ import annotations

import json
import os
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

from football_analytics_ml.prospective.opportunities import classify_opportunity

try:
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None


def append_failure(directory: Path, event: dict[str, Any]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "operational-failures.jsonl"
    record = {"recorded_at": datetime.now(timezone.utc).isoformat(), **event}
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(record, default=str) + "\n")
    return path


def read_failures(directory: Path) -> list[dict[str, Any]]:
    path = directory / "operational-failures.jsonl"
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


@contextmanager
def workflow_lock(path: Path) -> Iterator[bool]:
    """Return True when this process holds the lock. False means another run is active."""
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = path.open("a+", encoding="utf-8")
    acquired = False
    try:
        if fcntl is None:
            acquired = True
        else:
            try:
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
            except BlockingIOError:
                acquired = False
        yield acquired
    finally:
        if acquired and fcntl is not None:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()


def scan_fixtures(
    fixtures: list[dict[str, Any]],
    *,
    now: datetime,
    lead_hours: float = 24,
    early_window_hours: float = 3,
    policy_name: str = "lead-24h",
) -> dict[str, Any]:
    counts: dict[str, int] = {}
    rows = []
    for fixture in fixtures:
        state = classify_opportunity(
            kickoff=fixture["kickoff"],
            now=now,
            first_observed_at=fixture.get("first_observed_at"),
            predictions=list(fixture.get("predictions") or []),
            status=str(fixture.get("status") or "SCHEDULED"),
            lead_hours=lead_hours,
            early_window_hours=early_window_hours,
            policy_name=policy_name,
        )
        counts[state] = counts.get(state, 0) + 1
        if state in {"MISSED", "WINDOW_OPEN", "DISCOVERED_LATE"}:
            rows.append(
                {
                    "match_id": fixture.get("match_id"),
                    "match_name": fixture.get("match_name"),
                    "kickoff": fixture["kickoff"].isoformat(),
                    "state": state,
                    "status": fixture.get("status"),
                }
            )
    return {
        "generated_at": now.isoformat(),
        "policy_name": policy_name,
        "counts": counts,
        "attention": rows,
        "rewritten_timestamps": False,
    }


def sync_is_recent(latest_fetch: datetime | None, now: datetime, *, max_age_hours: float) -> bool:
    if latest_fetch is None:
        return False
    return latest_fetch >= now - timedelta(hours=max_age_hours)


def build_workflow_plan(
    *,
    config: dict[str, Any],
    now: datetime,
    latest_fetch: datetime | None,
    fixture_scan: dict[str, Any],
    execute: bool,
    include_sync: bool,
) -> dict[str, Any]:
    max_age = float(config.get("stale_fetch_hours", 48))
    recent = sync_is_recent(latest_fetch, now, max_age_hours=max_age)
    steps = [
        "verify_database",
        "optional_current_season_sync" if include_sync else "skip_provider_sync",
        "ingestion_health",
        "freshness_check",
        "fixture_discovery",
        "feature_generation",
        "model_inference",
        "immutable_prediction_storage",
        "result_association",
        "prospective_evaluation",
        "monitoring_report",
    ]
    blocked = []
    if execute and not recent and not include_sync:
        blocked.append("current_season_fetch_is_older_than_the_stale_window")
    if execute and include_sync and not config.get("allow_provider_sync_from_workflow", False):
        blocked.append("provider_sync_from_the_workflow_requires_allow_provider_sync_from_workflow")
    return {
        "kind": "prospective_workflow",
        "generated_at": now.isoformat(),
        "mode": "execute" if execute else "dry_run",
        "scheduler_enabled": bool(config.get("scheduler_enabled", False)),
        "provider_called": False,
        "include_sync": include_sync,
        "sync_recent": recent,
        "latest_fetch": None if latest_fetch is None else latest_fetch.isoformat(),
        "stale_fetch_hours": max_age,
        "steps": steps,
        "blocked_reasons": blocked,
        "fixture_scan": fixture_scan,
        "prediction_policy": "lead-24h",
        "allow_late": False,
        "notes": [
            "Dry-run does not store probabilities and does not call FootyStats.",
            "A missed window stays MISSED. Creation timestamps are not moved earlier.",
            "Synchronization is a separate explicit command unless both include_sync and allow_provider_sync_from_workflow are set.",
        ],
    }


def scheduler_health(
    *,
    config: dict[str, Any],
    now: datetime,
    lock_held_by_other: bool,
    latest_report: str | None,
    failure_count: int,
    fixture_scan: dict[str, Any],
) -> dict[str, Any]:
    enabled = bool(config.get("scheduler_enabled", False))
    return {
        "kind": "scheduler_health",
        "generated_at": now.isoformat(),
        "scheduler_enabled": enabled,
        "unattended_operation": False,
        "overlapping_run": lock_held_by_other,
        "latest_monitoring_report": latest_report,
        "recorded_failures": failure_count,
        "missed_windows": int(fixture_scan.get("counts", {}).get("MISSED", 0)),
        "open_windows": int(fixture_scan.get("counts", {}).get("WINDOW_OPEN", 0)),
        "discovered_late": int(fixture_scan.get("counts", {}).get("DISCOVERED_LATE", 0)),
        "restart_recovery": "Rerun the explicit workflow. Completed prediction rows stay immutable. A closed window is reported as MISSED.",
        "status": "disabled" if not enabled else ("blocked" if lock_held_by_other else "ready"),
    }


def write_json(path: Path, payload: dict[str, Any]) -> None:
    """Write JSON by replacing the destination only after the temporary file is complete."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(json.dumps(payload, indent=2, default=str) + "\n", encoding="utf-8")
    temporary.replace(path)


def environment_has_database() -> bool:
    return bool(os.environ.get("DATABASE_URL"))
