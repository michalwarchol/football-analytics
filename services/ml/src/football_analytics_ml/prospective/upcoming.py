"""Upcoming domestic fixtures and the next manual run.

This is a recommendation for an operator. It does not schedule a job.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

WARSAW = ZoneInfo("Europe/Warsaw")
EXCLUDED_STATUSES = {"FINISHED", "CANCELLED", "ABANDONED"}


def build_upcoming_report(
    fixtures: list[dict[str, Any]],
    *,
    now: datetime,
    min_lead_hours: float = 6,
    max_lead_hours: float = 48,
    policy_name: str = "manual-daily-v1",
    limit: int = 10,
) -> dict[str, Any]:
    """Describe the next target fixtures and when `pnpm daily` is useful."""
    if now.tzinfo is None:
        raise ValueError("now must be timezone-aware")
    considered: list[dict[str, Any]] = []
    excluded = {
        "finished": 0,
        "cancelled": 0,
        "invalid_kickoff": 0,
        "unsupported_competition": 0,
        "already_started": 0,
    }
    postponed: list[dict[str, Any]] = []
    for fixture in fixtures:
        status = str(fixture.get("status") or "UNKNOWN")
        competition = str(fixture.get("competition") or "")
        if fixture.get("target_league") is False:
            excluded["unsupported_competition"] += 1
            continue
        kickoff = fixture.get("kickoff")
        precision = str(fixture.get("kickoff_precision") or "")
        if not isinstance(kickoff, datetime) or precision != "INSTANT" or kickoff.tzinfo is None:
            excluded["invalid_kickoff"] += 1
            continue
        if status == "FINISHED":
            excluded["finished"] += 1
            continue
        if status in {"CANCELLED", "ABANDONED"}:
            excluded["cancelled"] += 1
            continue
        row = _fixture_row(
            fixture,
            kickoff=kickoff,
            now=now,
            min_lead_hours=min_lead_hours,
            max_lead_hours=max_lead_hours,
            policy_name=policy_name,
        )
        if status == "POSTPONED":
            row["eligibility"] = "invalid_fixture_status"
            row["eligibility_reason"] = "postponed"
            postponed.append(row)
            continue
        if status != "SCHEDULED":
            row["eligibility"] = "invalid_fixture_status"
            row["eligibility_reason"] = f"status_{status.lower()}"
            postponed.append(row)
            continue
        if kickoff <= now:
            excluded["already_started"] += 1
            continue
        considered.append(row)
    considered.sort(key=lambda item: (item["kickoff_sort"], item["match_id"]))
    selected = considered[:limit]
    for item in selected:
        item.pop("kickoff_sort", None)
    for item in postponed:
        item.pop("kickoff_sort", None)
    recommendation = recommend_next_run(considered, now=now)
    return {
        "kind": "upcoming_prediction_opportunities",
        "generated_at": _stamp(now),
        "policy_name": policy_name,
        "horizon_hours": {"minimum": min_lead_hours, "maximum": max_lead_hours},
        "eligible_from_rule": "kickoff - maximum lead",
        "eligible_until_rule": "kickoff - minimum lead",
        "limit": limit,
        "shown": len(selected),
        "available": len(considered),
        "fixtures": selected,
        "postponed_or_rescheduled": postponed,
        "excluded_counts": excluded,
        "currently_eligible": sum(1 for item in considered if item["eligibility"] == "eligible" and not item["prediction_exists"]),
        "recommendation": recommendation,
        "scheduled_automatically": False,
        "coverage_note": (
            "This is a recommendation for a manual run. One execution of pnpm daily does not "
            "guarantee that every later match will be covered."
        ),
    }


def operator_recommendation(
    *,
    fixture_recommendation: dict[str, Any] | None,
    freshness: dict[str, Any] | None,
    synchronization: dict[str, Any] | None,
) -> dict[str, Any]:
    """Explain the next manual action without ignoring a freshness block."""
    freshness = freshness or {}
    synchronization = synchronization or {}
    if freshness.get("allows_prediction") is False:
        competitions = freshness.get("competitions") if isinstance(freshness.get("competitions"), dict) else {}
        blocked: list[str] = []
        timestamps: list[dict[str, Any]] = []
        for name, row in competitions.items():
            if not isinstance(row, dict) or not row.get("blocked"):
                continue
            blocked.append(str(name))
            timestamps.append(
                {
                    "competition": name,
                    "source": row.get("timestamp_source"),
                    "timestamp": row.get("timestamp"),
                    "age_hours": row.get("age_hours"),
                    "validated_fetch_at": row.get("validated_fetch_at"),
                    "changed_data_at": row.get("changed_data_at"),
                    "reason": row.get("reason"),
                }
            )
        sync_status = str(synchronization.get("status") or "not_run")
        succeeded = sync_status == "succeeded"
        if succeeded:
            action = "inspect_freshness_timestamps"
            next_step = (
                "Do not repeat pnpm daily only to send another paid provider request. "
                "Synchronization already succeeded. Inspect the timestamps above and the per-competition "
                "checkpoint before spending another request."
            )
        elif sync_status == "failed":
            action = "repair_synchronization"
            next_step = (
                "Synchronization failed. Predictions cannot be generated until that failure is fixed. "
                "Do not ignore the provider error and retry blindly."
            )
        else:
            action = "sync_before_prediction"
            next_step = (
                "This run did not complete a provider synchronization. Predictions stay blocked until a "
                "complete validated refresh is inside the stale window. pnpm daily performs that refresh "
                "and will call the provider."
            )
        names = ", ".join(blocked) or "unknown"
        return {
            "action": action,
            "scheduled_automatically": False,
            "predictions_can_be_generated": False,
            "synchronization_succeeded": succeeded,
            "blocked_competitions": blocked,
            "timestamps_used": timestamps,
            "message": (
                "Prediction generation is blocked by the freshness gate. "
                f"Competitions: {names}. Synchronization status: {sync_status}. "
                "Predictions cannot be generated until the gate allows them. "
                f"{next_step}"
            ),
        }
    if isinstance(fixture_recommendation, dict):
        copied = dict(fixture_recommendation)
        copied["predictions_can_be_generated"] = copied.get("action") == "run_now"
        copied["synchronization_succeeded"] = synchronization.get("status") == "succeeded"
        return copied
    return {
        "action": "unavailable",
        "scheduled_automatically": False,
        "predictions_can_be_generated": False,
        "synchronization_succeeded": synchronization.get("status") == "succeeded",
        "message": "No fixture recommendation is available.",
    }


def recommend_next_run(fixtures: list[dict[str, Any]], *, now: datetime) -> dict[str, Any]:
    """Pick the earliest useful manual run. Nothing here starts a timer."""
    open_now = [
        item
        for item in fixtures
        if item.get("eligibility") == "eligible" and not item.get("prediction_exists")
    ]
    if open_now:
        earliest = min(item["eligible_from"]["utc"] for item in open_now)
        return {
            "action": "run_now",
            "scheduled_automatically": False,
            "earliest_eligible_from": earliest,
            "message": (
                "Eligible fixtures exist now. Predictions can be generated by running pnpm daily. "
                "This is a recommendation, not an automatic schedule. One run does not cover fixtures "
                "whose windows open later."
            ),
        }
    waiting = [
        item
        for item in fixtures
        if item.get("eligibility") == "too_early" and not item.get("prediction_exists") and item.get("eligible_from")
    ]
    if waiting:
        earliest_row = min(waiting, key=lambda item: item["eligible_from"]["utc"])
        earliest = earliest_row["eligible_from"]
        return {
            "action": "wait_for_window",
            "scheduled_automatically": False,
            "earliest_eligible_from": earliest["utc"],
            "earliest_eligible_from_warsaw": earliest["europe_warsaw"],
            "match_id": earliest_row["match_id"],
            "message": (
                f"No target fixture is inside the prediction window now. The earliest later window "
                f"opens at {earliest['utc']} UTC ({earliest['europe_warsaw']} Europe/Warsaw). "
                "Run pnpm daily manually during an open window. This is not a scheduled job, and one "
                "run does not cover every later match."
            ),
        }
    return {
        "action": "no_open_or_future_window",
        "scheduled_automatically": False,
        "earliest_eligible_from": None,
        "message": (
            "No upcoming target-league fixture is waiting for a prediction. "
            "This is a recommendation, not a scheduled run."
        ),
    }


def format_operator_summary(summary: dict[str, Any]) -> str:
    """Plain-text view of a daily summary. Timestamps in the source stay UTC."""
    sync = summary.get("synchronization") if isinstance(summary.get("synchronization"), dict) else {}
    predictions = summary.get("predictions") if isinstance(summary.get("predictions"), dict) else {}
    reasons = summary.get("skipped_prediction_reasons") if isinstance(summary.get("skipped_prediction_reasons"), dict) else {}
    categories = summary.get("skipped_prediction_categories") if isinstance(summary.get("skipped_prediction_categories"), dict) else {}
    stages = summary.get("stages") if isinstance(summary.get("stages"), dict) else {}
    lines = [
        "Football Analytics — Daily Update",
        "This is a manual recommendation. It is not an automatic schedule.",
        "",
        "Execution:",
        f"- Status: {summary.get('status')}",
        f"- Report: {summary.get('report_state')}",
        f"- Synchronization stage: {stages.get('synchronization')}",
        f"- Prediction stage: {stages.get('prediction')}",
        "",
        "Synchronization:",
        f"- Status: {sync.get('status')}",
        f"- Competitions synchronized: {len(summary.get('competitions_synchronized') or [])}",
        f"- API requests made: {summary.get('api_requests_made')}",
        f"- Fixtures added: {summary.get('fixtures_added')}",
        f"- Fixtures updated: {summary.get('fixtures_updated')}",
        "",
        "Predictions:",
        f"- Status: {predictions.get('status')}",
        f"- Generated: {summary.get('predictions_generated')}",
        f"- Skipped: {summary.get('predictions_skipped')}",
        f"- Skip reasons: {reasons or '{}'}",
        f"- Skip categories: {categories or '{}'}",
    ]
    warnings = summary.get("freshness_warnings") if isinstance(summary.get("freshness_warnings"), list) else []
    if warnings:
        lines.extend(["", "Freshness:"])
        lines.extend(f"- {warning}" for warning in warnings)
    upcoming = summary.get("upcoming_prediction_opportunities")
    lines.extend(["", "Upcoming fixtures:"])
    if not isinstance(upcoming, dict) or not upcoming.get("fixtures"):
        lines.append("- None stored.")
    else:
        for index, fixture in enumerate(upcoming["fixtures"], start=1):
            kickoff = fixture.get("kickoff") or {}
            start = fixture.get("eligible_from") or {}
            end = fixture.get("eligible_until") or {}
            lines.append(
                f"{index}. {fixture.get('home_team')} vs {fixture.get('away_team')} ({fixture.get('competition')})"
            )
            lines.append(f"   Kickoff: {kickoff.get('utc')} UTC ({kickoff.get('europe_warsaw')} Europe/Warsaw)")
            lines.append(f"   Eligible from: {start.get('utc')} UTC")
            lines.append(f"   Eligible until: {end.get('utc')} UTC")
            lines.append(
                f"   Eligibility: {fixture.get('eligibility')} ({fixture.get('eligibility_reason')}); "
                f"prediction exists: {fixture.get('prediction_exists')}"
            )
    recommendation = None
    if isinstance(upcoming, dict):
        recommendation = upcoming.get("recommendation")
    if not isinstance(recommendation, dict):
        recommendation = summary.get("next_recommended_manual_run")
    lines.extend(["", "Next recommended manual run:"])
    if isinstance(recommendation, dict):
        lines.append(str(recommendation.get("message")))
    else:
        lines.append("Unavailable.")
    coupe = summary.get("coupe_de_france")
    if isinstance(coupe, dict):
        lines.extend(
            [
                "",
                "Coupe de France:",
                f"- Availability: {coupe.get('availability')}",
                f"- Reason: {coupe.get('reason')}",
            ]
        )
    return "\n".join(lines)


def _fixture_row(
    fixture: dict[str, Any],
    *,
    kickoff: datetime,
    now: datetime,
    min_lead_hours: float,
    max_lead_hours: float,
    policy_name: str,
) -> dict[str, Any]:
    eligible_from = kickoff - timedelta(hours=max_lead_hours)
    eligible_until = kickoff - timedelta(hours=min_lead_hours)
    predictions = fixture.get("predictions") if isinstance(fixture.get("predictions"), list) else []
    same_kickoff = [
        row
        for row in predictions
        if str(row.get("policy_name")) == policy_name
        and str(row.get("timing")) == "ON_TIME"
        and str(row.get("record_status") or "ACTIVE") == "ACTIVE"
        and _same_instant(row.get("scheduled_kickoff"), kickoff)
    ]
    other_kickoff = [
        row
        for row in predictions
        if str(row.get("policy_name")) == policy_name
        and str(row.get("record_status") or "ACTIVE") == "ACTIVE"
        and not _same_instant(row.get("scheduled_kickoff"), kickoff)
    ]
    if now < eligible_from:
        eligibility = "too_early"
        reason = "beyond_horizon"
    elif now <= eligible_until:
        eligibility = "eligible"
        reason = "within_horizon"
    elif now < kickoff:
        eligibility = "too_close_to_kickoff"
        reason = "inside_minimum_lead"
    else:
        eligibility = "invalid_fixture_status"
        reason = "after_kickoff"
    if same_kickoff and eligibility == "eligible":
        reason = "already_predicted"
    versions = sorted(
        {
            f"{row.get('model_name')} {row.get('model_version')}"
            for row in same_kickoff
            if row.get("model_name") and row.get("model_version")
        }
    )
    policies = sorted({str(row.get("policy_name")) for row in same_kickoff if row.get("policy_name")})
    return {
        "match_id": str(fixture.get("match_id")),
        "competition": fixture.get("competition"),
        "home_team": fixture.get("home_team"),
        "away_team": fixture.get("away_team"),
        "kickoff": _stamp(kickoff),
        "kickoff_sort": kickoff.astimezone(timezone.utc).isoformat(),
        "status": fixture.get("status"),
        "hours_until_kickoff": (kickoff - now).total_seconds() / 3600,
        "eligibility": eligibility,
        "eligibility_reason": reason,
        "eligible_from": _stamp(eligible_from),
        "eligible_until": _stamp(eligible_until),
        "prediction_exists": bool(same_kickoff),
        "existing_policy": policies[0] if policies else None,
        "existing_model_versions": versions,
        "rescheduled": bool(other_kickoff),
    }


def _stamp(value: datetime) -> dict[str, str]:
    utc = value.astimezone(timezone.utc)
    return {"utc": utc.isoformat(), "europe_warsaw": utc.astimezone(WARSAW).isoformat()}


def _same_instant(left: object, right: datetime) -> bool:
    if not isinstance(left, datetime):
        return False
    if left.tzinfo is None or right.tzinfo is None:
        return False
    return left.astimezone(timezone.utc) == right.astimezone(timezone.utc)
