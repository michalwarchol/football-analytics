"""Manual daily refresh and prediction run.

The command is started by the operator. It does not enable the scheduler and
it does not call FootyStats unless mode is execute. A dry check writes no
probabilities. Stored probabilities stay immutable.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from football_analytics_ml.prospective.operations import workflow_lock
from football_analytics_ml.prospective.skip_reasons import category_counts
from football_analytics_ml.prospective.timing import classify_horizon_time

TARGET_LEAGUES = (
    "Premier League",
    "La Liga",
    "Serie A",
    "Bundesliga",
    "Ligue 1",
)
POLICY_NAME = "manual-daily-v1"
CLOCK_ORDER_TOLERANCE_SECONDS = 120
STEP_ORDER = (
    "check_configuration",
    "validate_credentials",
    "generate_sync_plan",
    "synchronize_current_competitions",
    "update_fixtures_results_statistics",
    "check_ingestion_health",
    "check_prediction_freshness",
    "identify_eligible_matches",
    "generate_predictions",
    "associate_results",
    "calculate_evaluation_metrics",
    "generate_monitoring_reports",
    "print_summary",
)


@dataclass
class CommandOutput:
    code: int
    payload: dict[str, Any] | None = None
    error: str | None = None


@dataclass
class DailyDependencies:
    plan: Callable[[], CommandOutput]
    sync: Callable[[], CommandOutput]
    health: Callable[[], CommandOutput]
    predict: Callable[[bool], dict[str, Any]]
    evaluate: Callable[[bool], dict[str, Any]]
    monitor: Callable[[bool], dict[str, Any]]
    on_failure: Callable[[dict[str, Any]], None] | None = None


@dataclass
class DailyResult:
    exit_code: int
    summary: dict[str, Any]
    steps: list[str] = field(default_factory=list)


def python_daily_args(mode: str, extra: list[str] | None = None) -> list[str]:
    """Arguments after the module name. A bare `--` is rejected before argparse sees it."""
    if mode not in {"check", "execute"}:
        raise ValueError("mode must be check or execute")
    args = ["daily", "--mode", mode, *(extra or [])]
    if any(item == "--" for item in args):
        raise ValueError("standalone -- is not a daily argument")
    return args


def pnpm_command(script: str, *flags: str) -> list[str]:
    command = ["pnpm", script, *flags]
    if any(item == "--" for item in command):
        raise ValueError("standalone -- is not forwarded to pnpm")
    return command


def validate_manual_daily_config(config: Mapping[str, Any], current_season: Mapping[str, Any] | None = None) -> list[str]:
    errors: list[str] = []
    section = config.get("manual_daily")
    if not isinstance(section, dict):
        return ["manual_daily configuration is missing"]
    if section.get("policy_name") != POLICY_NAME:
        errors.append("manual_daily.policy_name must be manual-daily-v1")
    try:
        minimum = float(section["min_lead_hours"])
        maximum = float(section["max_lead_hours"])
    except (KeyError, TypeError, ValueError):
        errors.append("prediction horizon must be numeric")
        minimum = 0
        maximum = 0
    if minimum <= 0 or maximum < minimum:
        errors.append("prediction horizon must satisfy 0 < min_lead_hours <= max_lead_hours")
    competitions = section.get("target_competitions")
    if not isinstance(competitions, list) or not competitions:
        errors.append("target competitions must list at least one domestic league")
    elif any(name not in TARGET_LEAGUES for name in competitions):
        errors.append("target competitions must be a subset of the five domestic leagues")
    versions = section.get("model_versions")
    deployment = str(config.get("deployment_version") or "")
    if not isinstance(versions, dict) or set(versions) != {"xgboost_c", "elo"}:
        errors.append("model versions must name xgboost_c and elo")
    elif any(str(value) != deployment for value in versions.values()):
        errors.append("model versions must match deployment_version")
    duplicate = section.get("duplicate_prevention")
    if not isinstance(duplicate, dict) or duplicate.get("overwrite_probabilities") is not False:
        errors.append("duplicate prevention must refuse probability overwrites")
    logging = section.get("logging")
    if not isinstance(logging, dict) or logging.get("format") != "json" or logging.get("redact_credentials") is not True:
        errors.append("logging must be JSON and must redact credentials")
    try:
        stale = float(section["stale_fetch_hours"])
    except (KeyError, TypeError, ValueError):
        errors.append("stale_fetch_hours must be numeric")
        stale = 0
    if stale <= 0:
        errors.append("stale_fetch_hours must be positive")
    if current_season is not None:
        if str(current_season.get("season") or "") != str(config.get("season") or ""):
            errors.append("current-season config season does not match prospective season")
        if current_season.get("provider") != "footystats":
            errors.append("current-season provider must be footystats")
    return errors


def assess_credentials(env: Mapping[str, str]) -> dict[str, Any]:
    raw = env.get("FOOTYSTATS_API_KEY", "")
    value = raw.strip().strip('"').strip("'")
    if not value:
        return {"present": False, "accepted": False, "reason": "missing"}
    if value == "example":
        return {"present": True, "accepted": False, "reason": "example_key"}
    return {"present": True, "accepted": True, "reason": None, "length": len(value)}


def redact_text(text: str, secrets: list[str]) -> str:
    redacted = text
    for secret in secrets:
        cleaned = secret.strip()
        if len(cleaned) >= 8:
            redacted = redacted.replace(cleaned, "[redacted]")
    return redacted


def prediction_identity_conflict(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    keys = ("match_id", "model_name", "model_version", "policy_name", "scheduled_kickoff")
    return all(left.get(key) == right.get(key) for key in keys)


def horizon_eligibility(
    *,
    competition: str,
    status: str,
    kickoff_precision: str,
    kickoff: datetime,
    created_at: datetime,
    competitions: set[str],
    min_lead_hours: float,
    max_lead_hours: float,
    policy_name: str = POLICY_NAME,
) -> tuple[bool, str]:
    if competition not in competitions:
        return False, "outside_target_competitions"
    if kickoff_precision != "INSTANT":
        return False, "kickoff_not_instant"
    if status != "SCHEDULED":
        return False, "postponed" if status == "POSTPONED" else f"status_{status.lower()}"
    decision = classify_horizon_time(
        kickoff=kickoff,
        created_at=created_at,
        min_lead_hours=min_lead_hours,
        max_lead_hours=max_lead_hours,
        policy_name=policy_name,
    )
    if decision.action != "store" or decision.policy_name != policy_name:
        return False, decision.reason
    return True, "eligible"


def freshness_age_hours(
    reference: datetime,
    observed: datetime,
    *,
    tolerance_seconds: float = CLOCK_ORDER_TOLERANCE_SECONDS,
) -> dict[str, Any]:
    """Age of a validated timestamp against one reference clock.

    A timestamp a few seconds after the reference is the ordering of a sync
    that finished after the workflow clock was captured. A larger future
    timestamp is reported as clock skew and is not treated as fresh data.
    """
    if reference.tzinfo is None or observed.tzinfo is None:
        raise ValueError("freshness timestamps must be timezone-aware")
    delta = reference.astimezone(timezone.utc) - observed.astimezone(timezone.utc)
    if delta >= timedelta(0):
        return {"age_hours": delta.total_seconds() / 3600, "anomaly": None}
    if delta >= timedelta(seconds=-tolerance_seconds):
        return {"age_hours": 0.0, "anomaly": "within_clock_order_tolerance"}
    return {"age_hours": delta.total_seconds() / 3600, "anomaly": "clock_skew"}


def assess_league_freshness(
    health: Mapping[str, Any] | None,
    *,
    now: datetime,
    stale_hours: float,
    competitions: list[str],
) -> dict[str, Any]:
    if now.tzinfo is None:
        raise ValueError("freshness reference time must be timezone-aware")
    if not isinstance(health, Mapping):
        return _freshness_result("UNKNOWN", ["Ingestion health is unavailable."], {}, [], [], False, now)
    leagues = health.get("leagues")
    if not isinstance(leagues, list):
        return _freshness_result("UNKNOWN", ["Ingestion health has no league list."], {}, [], [], False, now)
    by_name = {row.get("competition"): row for row in leagues if isinstance(row, dict)}
    warnings: list[str] = []
    ages: dict[str, float] = {}
    details: dict[str, dict[str, Any]] = {}
    adjustments: list[dict[str, Any]] = []
    anomalies: list[dict[str, Any]] = []
    blocks = False
    for name in competitions:
        row = by_name.get(name)
        if not isinstance(row, dict):
            warnings.append(f"{name} is absent from the ingestion health report.")
            blocks = True
            details[name] = _competition_freshness(blocked=True, reason="absent")
            continue
        synchronization = row.get("synchronization") if isinstance(row.get("synchronization"), dict) else {}
        changed_at = synchronization.get("lastChangedDataAt") or row.get("latestFetchedAt")
        checked = _parse_time(synchronization.get("lastSuccessfulCompleteSyncAt"))
        validated = _parse_time(synchronization.get("lastSuccessfulValidatedFetchAt"))
        if checked is None:
            warnings.append(
                f"{name} has no successful complete synchronization. "
                "A changed fixture observation is not a synchronization check."
            )
            blocks = True
            details[name] = _competition_freshness(
                blocked=True,
                reason="missing_complete_synchronization",
                changed_data_at=changed_at if isinstance(changed_at, str) else None,
                validated_fetch_at=None if validated is None else validated.isoformat(),
            )
            continue
        measured = freshness_age_hours(now, checked)
        age = float(measured["age_hours"])
        ages[name] = age
        anomaly = measured["anomaly"]
        detail = _competition_freshness(
            blocked=False,
            reason="recent",
            timestamp=checked.isoformat(),
            timestamp_source="last_successful_complete_sync",
            age_hours=age,
            validated_fetch_at=None if validated is None else validated.isoformat(),
            changed_data_at=changed_at if isinstance(changed_at, str) else None,
            completion_state=synchronization.get("completionState"),
        )
        if anomaly == "within_clock_order_tolerance":
            adjustments.append({"competition": name, "anomaly": anomaly, "timestamp": checked.isoformat()})
        elif anomaly == "clock_skew":
            warnings.append(
                f"{name} synchronization timestamp {checked.isoformat()} is {abs(age):.1f} hours ahead of the reference clock."
            )
            anomalies.append({"competition": name, "anomaly": anomaly, "age_hours": age, "timestamp": checked.isoformat()})
            detail["blocked"] = True
            detail["reason"] = "clock_skew"
            blocks = True
        elif age > stale_hours:
            warnings.append(
                f"{name} last successful complete synchronization is {age:.1f} hours old ({checked.isoformat()})."
            )
            detail["blocked"] = True
            detail["reason"] = "stale_complete_synchronization"
            blocks = True
        if int(row.get("fixtures") or 0) == 0:
            warnings.append(f"{name} has no stored fixtures.")
            detail["blocked"] = True
            detail["reason"] = "missing_current_season_fixtures"
            blocks = True
        details[name] = detail
    return _freshness_result(
        "BLOCKED" if blocks else "RECENT",
        warnings,
        ages,
        adjustments,
        anomalies,
        not blocks,
        now,
        details,
    )


def _competition_freshness(**fields: Any) -> dict[str, Any]:
    detail = {
        "blocked": False,
        "reason": None,
        "timestamp": None,
        "timestamp_source": None,
        "age_hours": None,
        "validated_fetch_at": None,
        "changed_data_at": None,
        "completion_state": None,
    }
    detail.update(fields)
    return detail


def _freshness_result(
    status: str,
    warnings: list[str],
    ages: dict[str, float],
    adjustments: list[dict[str, Any]],
    anomalies: list[dict[str, Any]],
    allows: bool,
    now: datetime,
    competitions: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "status": status,
        "warnings": warnings,
        "age_hours": ages,
        "clock_adjustments": adjustments,
        "anomalies": anomalies,
        "allows_prediction": allows,
        "reference_time": now.astimezone(timezone.utc).isoformat(),
        "competitions": competitions or {},
    }


def finished_league_matches(payload: Mapping[str, Any] | None) -> int | None:
    if not isinstance(payload, Mapping):
        return None
    leagues = payload.get("leagues")
    if not isinstance(leagues, list):
        return None
    total = 0
    for league in leagues:
        if not isinstance(league, dict):
            return None
        by_status = league.get("byStatus")
        if not isinstance(by_status, dict):
            return None
        total += int(by_status.get("FINISHED") or 0)
    return total


def summarize_sync_reports(payload: Mapping[str, Any] | None) -> dict[str, Any]:
    """Sum only counts the sync report actually carried. Missing counts stay null."""
    reports = [] if not isinstance(payload, Mapping) else payload.get("reports")
    if not isinstance(reports, list):
        reports = []
    rows: list[dict[str, Any]] = []
    errors: list[str] = []
    for report in reports:
        if not isinstance(report, dict):
            continue
        if report.get("stoppedReason"):
            errors.append(str(report["stoppedReason"]))
        for result in report.get("results") or []:
            if isinstance(result, dict):
                rows.append(result)
                if result.get("status") in {"FAILED", "PARTIAL"}:
                    errors.append(f"{result.get('competitionName')}: {result.get('status')}: {result.get('message')}")
    request_values = [row.get("providerRequests") for row in rows]
    requests_complete = all(isinstance(value, int) for value in request_values) and bool(rows)
    inserted_rows = [row for row in rows if row.get("status") == "COMPLETED"]
    inserted_complete = bool(inserted_rows) and all(isinstance(row.get("fixturesInserted"), int) for row in inserted_rows)
    updated_complete = bool(inserted_rows) and all(isinstance(row.get("fixturesUpdated"), int) for row in inserted_rows)
    finished_complete = bool(inserted_rows) and all(isinstance(row.get("finishedMatchesInPayload"), int) for row in inserted_rows)
    return {
        "competitions": [
            {
                "name": row.get("competitionName"),
                "status": row.get("status"),
                "provider_requests": row.get("providerRequests"),
                "fixtures_inserted": row.get("fixturesInserted"),
                "fixtures_updated": row.get("fixturesUpdated"),
                "finished_matches_in_payload": row.get("finishedMatchesInPayload"),
            }
            for row in rows
        ],
        "api_requests_made": sum(int(value) for value in request_values) if requests_complete else None,
        "api_requests_complete": requests_complete,
        "fixtures_added": sum(int(row["fixturesInserted"]) for row in inserted_rows) if inserted_complete else None,
        "fixtures_updated": sum(int(row["fixturesUpdated"]) for row in inserted_rows) if updated_complete else None,
        "matches_finished_in_synced_payload": sum(int(row["finishedMatchesInPayload"]) for row in inserted_rows) if finished_complete else None,
        "operational_errors": errors,
        "succeeded": bool(rows) and not errors and all(row.get("status") in {"COMPLETED", "SKIPPED"} for row in rows),
    }


def classify_operational_error(text: str) -> str:
    lowered = text.lower()
    if "429" in text or "http_429" in lowered or "rate" in lowered:
        return "api_rate_limit"
    if "authentication" in lowered or "rejected this key" in lowered or "example_key" in lowered or "401" in text or "403" in text:
        return "footystats_authentication"
    if "database" in lowered or "econnrefused" in lowered or "can't reach database" in lowered:
        return "database_connection"
    if "503" in text or "502" in text or "timed out" in lowered or "downtime" in lowered:
        return "provider_downtime"
    if "model.json" in lowered or "artifact" in lowered:
        return "missing_model_artifacts"
    if "stale" in lowered:
        return "stale_data"
    return "operational"


def skipped_reason_counts(prediction: Mapping[str, Any]) -> dict[str, int]:
    counts: dict[str, int] = {}
    skipped = prediction.get("skipped")
    if isinstance(skipped, list):
        for row in skipped:
            reason = str(row.get("reason") if isinstance(row, dict) else row)
            counts[reason] = counts.get(reason, 0) + 1
    duplicates = int(prediction.get("duplicates") or 0)
    if duplicates:
        counts["duplicate"] = counts.get("duplicate", 0) + duplicates
    return counts


def extract_json_object(text: str, required_key: str) -> dict[str, Any] | None:
    decoder = json.JSONDecoder()
    found: dict[str, Any] | None = None
    index = 0
    while index < len(text):
        start = text.find("{", index)
        if start < 0:
            break
        try:
            value, offset = decoder.raw_decode(text[start:])
        except json.JSONDecodeError:
            index = start + 1
            continue
        if isinstance(value, dict) and required_key in value:
            found = value
        index = start + max(offset, 1)
    return found


def run_manual_daily(
    *,
    config: Mapping[str, Any],
    current_season: Mapping[str, Any] | None,
    execute: bool,
    env: Mapping[str, str],
    now: datetime,
    dependencies: DailyDependencies,
    lock_path: Path,
    workflow_lock_path: Path,
    artifacts_missing: list[str],
    secret_values: list[str] | None = None,
    clock: Callable[[], datetime] | None = None,
) -> DailyResult:
    secrets = [value for value in (secret_values or []) if value]
    steps: list[str] = []
    errors: list[dict[str, str]] = []
    summary: dict[str, Any] = _empty_summary(execute, now)
    summary["missing_model_artifacts"] = list(artifacts_missing)
    with workflow_lock(lock_path) as acquired:
        if not acquired:
            summary["operational_errors"].append({"kind": "duplicate_execution", "message": "Another daily run holds the lock."})
            summary["status"] = "overlap"
            _finish(summary, steps)
            return DailyResult(1, summary, steps)
        with workflow_lock(workflow_lock_path) as workflow_acquired:
            if not workflow_acquired:
                summary["operational_errors"].append({"kind": "duplicate_execution", "message": "The prospective workflow lock is already held."})
                summary["status"] = "overlap"
                _finish(summary, steps)
                return DailyResult(1, summary, steps)
            try:
                return _run_locked(
                    config=config,
                    current_season=current_season,
                    execute=execute,
                    env=env,
                    now=now,
                    dependencies=dependencies,
                    artifacts_missing=artifacts_missing,
                    secrets=secrets,
                    steps=steps,
                    errors=errors,
                    summary=summary,
                    clock=clock or (lambda: now),
                )
            except Exception as error:  # noqa: BLE001 - a final report must not stay RUNNING
                message = redact_text(str(error), secrets)
                summary["operational_errors"].append({"kind": classify_operational_error(message), "message": message})
                summary["status"] = "failed"
                _finish(summary, steps)
                return DailyResult(1, _redact_summary(summary, secrets), steps)


def _run_locked(
    *,
    config: Mapping[str, Any],
    current_season: Mapping[str, Any] | None,
    execute: bool,
    env: Mapping[str, str],
    now: datetime,
    dependencies: DailyDependencies,
    artifacts_missing: list[str],
    secrets: list[str],
    steps: list[str],
    errors: list[dict[str, str]],
    summary: dict[str, Any],
    clock: Callable[[], datetime],
) -> DailyResult:
    steps.append("check_configuration")
    config_errors = validate_manual_daily_config(config, current_season)
    if not env.get("DATABASE_URL"):
        config_errors.append("DATABASE_URL is not set")
    summary["configuration_errors"] = config_errors
    if config.get("scheduler_enabled"):
        summary["freshness_warnings"].append("scheduler_enabled is true. This command does not start a scheduler.")
    if config_errors:
        summary["status"] = "configuration_error"
        _fail(summary, errors, dependencies, "configuration", "; ".join(config_errors))
        _finish(summary, steps)
        return DailyResult(2, summary, steps)

    steps.append("validate_credentials")
    credentials = assess_credentials(env)
    summary["credentials"] = {key: value for key, value in credentials.items() if key != "length"}
    summary["credentials"]["length"] = credentials.get("length")
    if not credentials["accepted"]:
        summary["status"] = "credentials_rejected"
        _fail(summary, errors, dependencies, classify_operational_error(str(credentials["reason"])), str(credentials["reason"]))
        _finish(summary, steps)
        return DailyResult(2, _redact_summary(summary, secrets), steps)

    section = config["manual_daily"]
    steps.append("generate_sync_plan")
    plan = dependencies.plan()
    summary["sync_plan"] = _public_plan(plan.payload)
    if plan.code != 0 or plan.payload is None:
        summary["synchronization"]["status"] = "not_run"
        _fail(summary, errors, dependencies, classify_operational_error(plan.error or "plan failed"), plan.error or "The current-season plan failed.")
        _finish(summary, steps)
        return DailyResult(1, _redact_summary(summary, secrets), steps)
    summary["api_request_estimate"] = {
        "available_competitions": plan.payload.get("estimatedRequests"),
        "estimated_league_match_requests_before_pagination": plan.payload.get("estimatedRequests"),
        "min_interval_ms": None if current_season is None else current_season.get("minIntervalMs"),
        "note": "One league-matches request per available competition before extra pages. Retries are not included. Discovery is not part of this command.",
    }

    before_finished: int | None = None
    if execute:
        steps.append("synchronize_current_competitions")
        steps.append("update_fixtures_results_statistics")
        before = dependencies.health()
        before_finished = finished_league_matches(before.payload) if before.code == 0 else None
        sync = dependencies.sync()
        sync_summary = summarize_sync_reports(sync.payload)
        summary["synchronization"] = {
            "status": "succeeded" if sync.code == 0 and sync_summary["succeeded"] else "failed",
            "exit_code": sync.code,
            "provider_called": True,
        }
        summary["provider_called"] = True
        summary["competitions_synchronized"] = [
            row["name"] for row in sync_summary["competitions"] if row["status"] in {"COMPLETED", "SKIPPED"}
        ]
        summary["api_requests_made"] = sync_summary["api_requests_made"]
        summary["api_requests_complete"] = sync_summary["api_requests_complete"]
        summary["fixtures_added"] = sync_summary["fixtures_added"]
        summary["fixtures_updated"] = sync_summary["fixtures_updated"]
        summary["matches_finished_in_synced_payload"] = sync_summary["matches_finished_in_synced_payload"]
        for message in sync_summary["operational_errors"]:
            _fail(summary, errors, dependencies, classify_operational_error(message), message)
        if sync.code != 0 or not sync_summary["succeeded"]:
            summary["predictions"]["status"] = "blocked_synchronization_failed"
            _record_health_and_stop(
                summary=summary,
                steps=steps,
                errors=errors,
        dependencies=dependencies,
        section=section,
        before_finished=before_finished,
        secrets=secrets,
        allow_prediction=False,
        clock=clock,
    )
            return DailyResult(1, _redact_summary(summary, secrets), steps)
    else:
        summary["synchronization"] = {"status": "skipped_dry_run", "exit_code": None, "provider_called": False}
        summary["provider_called"] = False
        summary["api_requests_made"] = 0
        summary["api_requests_complete"] = True

    _record_health_and_stop(
        summary=summary,
        steps=steps,
        errors=errors,
        dependencies=dependencies,
        section=section,
        before_finished=before_finished,
        secrets=secrets,
        allow_prediction=execute,
        clock=clock,
    )
    blocked = summary["predictions"]["status"]
    if blocked == "blocked_health":
        return DailyResult(1, _redact_summary(summary, secrets), steps)
    if blocked in {"blocked_stale_data", "blocked_synchronization_failed"}:
        return DailyResult(1 if execute else 0, _redact_summary(summary, secrets), steps)

    if artifacts_missing:
        summary["predictions"]["status"] = "blocked_missing_artifacts"
        for path in artifacts_missing:
            _fail(summary, errors, dependencies, "missing_model_artifacts", path)
        _evaluate_existing(summary, steps, dependencies, execute=False)
        _finish(summary, steps)
        return DailyResult(1, _redact_summary(summary, secrets), steps)

    steps.append("identify_eligible_matches")
    steps.append("generate_predictions")
    try:
        prediction = dependencies.predict(execute)
    except Exception as error:  # noqa: BLE001 - the summary must record the failure instead of skipping it
        message = redact_text(str(error), secrets)
        summary["predictions"]["status"] = "failed"
        _fail(summary, errors, dependencies, classify_operational_error(message), message)
        _finish(summary, steps)
        return DailyResult(1, _redact_summary(summary, secrets), steps)
    _apply_prediction(summary, prediction, execute)
    _evaluate_existing(summary, steps, dependencies, execute=execute)
    if summary["predictions"]["failures"]:
        summary["status"] = "failed"
        _finish(summary, steps)
        return DailyResult(1, _redact_summary(summary, secrets), steps)
    summary["status"] = "completed"
    _finish(summary, steps)
    return DailyResult(0, _redact_summary(summary, secrets), steps)


def _record_health_and_stop(
    *,
    summary: dict[str, Any],
    steps: list[str],
    errors: list[dict[str, str]],
    dependencies: DailyDependencies,
    section: Mapping[str, Any],
    before_finished: int | None,
    secrets: list[str],
    allow_prediction: bool,
    clock: Callable[[], datetime],
) -> int:
    del secrets
    steps.append("check_ingestion_health")
    health = dependencies.health()
    if health.code != 0 or health.payload is None:
        summary["predictions"]["status"] = "blocked_health"
        _fail(summary, errors, dependencies, classify_operational_error(health.error or "database"), health.error or "Ingestion health failed.")
        _finish(summary, steps)
        return 1
    after_finished = finished_league_matches(health.payload)
    if before_finished is not None and after_finished is not None:
        summary["matches_completed"] = after_finished - before_finished
    else:
        summary["matches_completed"] = None
    steps.append("check_prediction_freshness")
    reference = clock()
    if reference.tzinfo is None:
        reference = reference.replace(tzinfo=timezone.utc)
    freshness = assess_league_freshness(
        health.payload,
        now=reference,
        stale_hours=float(section["stale_fetch_hours"]),
        competitions=[str(name) for name in section["target_competitions"]],
    )
    summary["freshness"] = {key: value for key, value in freshness.items() if key != "warnings"}
    summary["freshness_warnings"].extend(freshness["warnings"])
    if summary["mode"] != "execute" and not freshness["allows_prediction"]:
        summary["freshness_warnings"].append("An execute run would stop before storing predictions because the data is stale or missing.")
        summary["predictions"]["would_block"] = "stale_data"
    if allow_prediction and not freshness["allows_prediction"]:
        summary["predictions"]["status"] = "blocked_stale_data"
        _fail(summary, errors, dependencies, "stale_data", "Prediction generation stopped because current-season data is stale or missing.")
        _evaluate_existing(summary, steps, dependencies, execute=False)
        _finish(summary, steps)
        return 1
    if not allow_prediction and summary["predictions"]["status"] == "blocked_synchronization_failed":
        summary["freshness_warnings"].append("New predictions were not generated because synchronization failed.")
        _evaluate_existing(summary, steps, dependencies, execute=False)
        _finish(summary, steps)
        return 1
    return 0


def _evaluate_existing(summary: dict[str, Any], steps: list[str], dependencies: DailyDependencies, *, execute: bool) -> None:
    if "associate_results" in steps:
        return
    steps.append("associate_results")
    steps.append("calculate_evaluation_metrics")
    try:
        report = dependencies.evaluate(execute)
    except Exception as error:  # noqa: BLE001
        summary["evaluation"] = None
        summary["operational_errors"].append({"kind": "operational", "message": str(error)})
        steps.append("generate_monitoring_reports")
        _write_monitoring(summary, dependencies)
        return
    summary["evaluation"] = _public_evaluation(report)
    summary["outcomes_evaluated"] = report.get("completed_comparison_matches")
    comparison = report.get("comparison_on_identical_fixtures")
    if isinstance(comparison, dict):
        summary["xgboost_log_loss"] = _model_log_loss(comparison.get("xgboost_c"))
        summary["elo_log_loss"] = _model_log_loss(comparison.get("elo"))
    steps.append("generate_monitoring_reports")
    _write_monitoring(summary, dependencies)


def _write_monitoring(summary: dict[str, Any], dependencies: DailyDependencies) -> None:
    """Persist monitoring for an execute run, including one that stops before new predictions."""
    try:
        summary["monitoring"] = dependencies.monitor(summary.get("mode") == "execute")
    except Exception as error:  # noqa: BLE001
        summary["operational_errors"].append({"kind": "operational", "message": str(error)})


def _apply_prediction(summary: dict[str, Any], prediction: Mapping[str, Any], execute: bool) -> None:
    stored = int(prediction.get("stored") or 0)
    reasons = skipped_reason_counts(prediction)
    failures = prediction.get("failures") if isinstance(prediction.get("failures"), list) else []
    duplicates = int(prediction.get("duplicates") or 0)
    categories = category_counts(list(prediction.get("skipped") or []), duplicates=duplicates)
    would_block = summary["predictions"].get("would_block")
    if not execute:
        status = "skipped_dry_run"
    elif failures:
        status = "generated" if stored else "failed"
    elif stored == 0 and duplicates:
        status = "unchanged"
    elif stored == 0:
        status = "none_eligible"
    else:
        status = "generated"
    summary["predictions"] = {
        "status": status,
        "generated": stored if execute else 0,
        "candidates": len(prediction.get("dry_run_rows") or []) if not execute else stored,
        "skipped": sum(reasons.values()),
        "skipped_reasons": reasons,
        "duplicates": duplicates,
        "failures": failures,
        "policy_name": prediction.get("policy_name") or POLICY_NAME,
        "categories": categories,
    }
    if would_block:
        summary["predictions"]["would_block"] = would_block
    summary["predictions_generated"] = summary["predictions"]["generated"]
    summary["predictions_skipped"] = summary["predictions"]["skipped"]
    summary["skipped_prediction_reasons"] = reasons
    summary["skipped_prediction_categories"] = categories
    summary["probabilities_overwritten"] = False
    for failure in failures:
        message = str(failure.get("error") if isinstance(failure, dict) else failure)
        summary["operational_errors"].append({"kind": classify_operational_error(message), "message": message})


def _public_evaluation(report: Mapping[str, Any]) -> dict[str, Any]:
    comparison = report.get("comparison_on_identical_fixtures")
    comparison_map = comparison if isinstance(comparison, dict) else {}
    return {
        "policy_name": report.get("policy_name"),
        "completed_comparison_matches": report.get("completed_comparison_matches"),
        "lead_time_groups": report.get("lead_time_groups"),
        "comparison_exclusions": report.get("comparison_exclusions"),
        "cross_policy": report.get("cross_policy"),
        "xgboost_log_loss": _model_log_loss(comparison_map.get("xgboost_c")),
        "elo_log_loss": _model_log_loss(comparison_map.get("elo")),
    }


def _model_log_loss(body: object) -> float | None:
    if not isinstance(body, dict) or not body.get("matches"):
        return None
    value = body.get("log_loss")
    return None if value is None else float(value)


def _public_plan(payload: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(payload, Mapping):
        return None
    competitions = payload.get("competitions")
    names = []
    if isinstance(competitions, list):
        names = [row.get("name") for row in competitions if isinstance(row, dict) and row.get("availability") == "AVAILABLE"]
    return {
        "season": payload.get("season"),
        "estimated_requests": payload.get("estimatedRequests"),
        "available": names,
        "provider_called": False,
    }


def _empty_summary(execute: bool, now: datetime) -> dict[str, Any]:
    return {
        "kind": "manual_daily",
        "policy_name": POLICY_NAME,
        "mode": "execute" if execute else "check",
        "generated_at": now.isoformat(),
        "scheduler_started": False,
        "provider_called": False,
        "probabilities_overwritten": False,
        "automatic_tuning": False,
        "automatic_promotion": False,
        "shadow_inference": False,
        "status": "RUNNING",
        "status_detail": None,
        "report_state": "intermediate",
        "stages": {"synchronization": "NOT_RUN", "prediction": "NOT_RUN"},
        "credentials": {},
        "configuration_errors": [],
        "competitions_synchronized": [],
        "api_request_estimate": None,
        "api_requests_made": None,
        "api_requests_complete": None,
        "fixtures_added": None,
        "fixtures_updated": None,
        "matches_completed": None,
        "matches_finished_in_synced_payload": None,
        "predictions_generated": None,
        "predictions_skipped": None,
        "skipped_prediction_reasons": {},
        "skipped_prediction_categories": {},
        "predictions": {"status": "not_run", "generated": None, "skipped": None, "failures": []},
        "outcomes_evaluated": None,
        "xgboost_log_loss": None,
        "elo_log_loss": None,
        "freshness_warnings": [],
        "operational_errors": [],
        "synchronization": {"status": "not_run", "provider_called": False},
        "evaluation": None,
        "monitoring": None,
        "steps": [],
    }


def _fail(summary: dict[str, Any], errors: list[dict[str, str]], dependencies: DailyDependencies, kind: str, message: str) -> None:
    record = {"kind": kind, "message": message}
    errors.append(record)
    summary["operational_errors"].append(record)
    if dependencies.on_failure is not None and summary["mode"] == "execute":
        dependencies.on_failure(record)


def _finish(summary: dict[str, Any], steps: list[str]) -> None:
    if "print_summary" not in steps:
        steps.append("print_summary")
    summary["steps"] = list(steps)
    _seal(summary)


def _seal(summary: dict[str, Any]) -> None:
    """Replace the in-progress status with one terminal lifecycle value."""
    if summary.get("report_state") == "final":
        return
    sync_status = (summary.get("synchronization") or {}).get("status") if isinstance(summary.get("synchronization"), dict) else None
    if sync_status == "succeeded":
        sync_stage = "SUCCESS"
    elif sync_status == "failed":
        sync_stage = "FAILED"
    elif sync_status == "skipped_dry_run":
        sync_stage = "SKIPPED"
    else:
        sync_stage = "NOT_RUN"
    prediction_status = (summary.get("predictions") or {}).get("status") if isinstance(summary.get("predictions"), dict) else None
    if prediction_status in {
        "blocked_stale_data",
        "blocked_health",
        "blocked_missing_artifacts",
        "blocked_synchronization_failed",
    }:
        prediction_stage = "BLOCKED"
    elif prediction_status == "failed":
        prediction_stage = "FAILED"
    elif prediction_status in {"generated", "unchanged", "none_eligible"}:
        prediction_stage = "COMPLETED"
    elif prediction_status == "skipped_dry_run":
        prediction_stage = "SKIPPED"
    else:
        prediction_stage = "NOT_RUN"
    current = str(summary.get("status") or "")
    if current in {"overlap", "configuration_error", "credentials_rejected", "failed"}:
        lifecycle = "FAILED"
        detail = current
    elif sync_stage == "FAILED" or prediction_stage == "FAILED":
        lifecycle = "FAILED"
        detail = str(prediction_status or sync_status or "failed")
    elif prediction_stage == "BLOCKED" and summary.get("mode") == "execute":
        lifecycle = "BLOCKED"
        detail = str(prediction_status)
    else:
        lifecycle = "COMPLETED"
        detail = str(prediction_status or "completed")
    summary["stages"] = {"synchronization": sync_stage, "prediction": prediction_stage}
    summary["status"] = lifecycle
    summary["status_detail"] = detail
    summary["report_state"] = "final"


def _redact_summary(summary: dict[str, Any], secrets: list[str]) -> dict[str, Any]:
    encoded = redact_text(json.dumps(summary, default=str), secrets)
    return json.loads(encoded)


def _parse_time(value: object) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=timezone.utc)


def missing_model_artifacts(root: Path, version: str) -> list[str]:
    deployment = root / "services" / "ml" / "artifacts" / "prospective"
    required = [
        deployment / "deployment.json",
        deployment / "xgboost_c" / version / "model.json",
        deployment / "elo" / version / "model.json",
    ]
    return [str(path) for path in required if not path.is_file()]
