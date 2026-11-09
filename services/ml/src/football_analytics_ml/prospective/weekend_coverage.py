"""Read-only weekend coverage for stored fixtures and prospective rows.

The report reads rows that the caller already loaded. It does not call a
provider and it does not invent scores.
"""

from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from football_analytics_ml.prospective.ledger import classify_match_outcome

WARSAW = ZoneInfo("Europe/Warsaw")
TARGET_LEAGUES = ("Premier League", "La Liga", "Serie A", "Bundesliga", "Ligue 1")
EXPECTED_VERSIONS = (
    ("xgboost_c", "1.0.0"),
    ("xgboost_c", "1.1.0"),
    ("elo", "1.0.0"),
    ("elo", "1.1.0"),
)
PROVIDER_REQUESTS = 0


def warsaw_weekend_bounds(start_date: date, end_date: date) -> tuple[datetime, datetime]:
    """Inclusive Europe/Warsaw dates converted to a half-open UTC interval."""
    start = datetime(start_date.year, start_date.month, start_date.day, tzinfo=WARSAW)
    end = datetime(end_date.year, end_date.month, end_date.day, tzinfo=WARSAW) + timedelta(days=1)
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


def build_weekend_coverage(
    fixtures: list[dict[str, Any]],
    *,
    policy_name: str,
    window_start: datetime,
    window_end: datetime,
    reference_time: datetime | None = None,
    as_of: datetime | None = None,
    expected_versions: tuple[tuple[str, str], ...] = EXPECTED_VERSIONS,
    leagues: tuple[str, ...] = TARGET_LEAGUES,
) -> dict[str, Any]:
    selected = [fixture for fixture in fixtures if _in_window(fixture, window_start, window_end, leagues)]
    counts: Counter[str] = Counter()
    reasons: Counter[str] = Counter()
    rows = []
    for fixture in selected:
        classified = _classify_fixture(
            fixture,
            policy_name=policy_name,
            reference_time=reference_time,
            as_of=as_of or datetime.now(timezone.utc),
            expected_versions=expected_versions,
        )
        for name, present in classified["flags"].items():
            if present:
                counts[name] += 1
        reason = str(classified["row"].get("outcome") or "")
        if reason and reason != "eligible":
            reasons[reason] += 1
        rows.append(classified["row"])
    definitions = {
        "target_fixtures": "Target-league fixtures whose kickoff is inside the Europe/Warsaw window.",
        "valid_completed_outcomes": "FINISHED fixtures with a regulation score. Missing scores stay unresolved.",
        "with_prospective_predictions": "Fixtures with at least one stored row for the policy.",
        "with_all_four_model_versions": "Active on-time rows for the current kickoff cover all four expected versions.",
        "missing_predictions": "Fixtures with no stored row for the policy. This is not evidence that a match was played.",
        "excluded_due_to_timing": "No active on-time 6-48h row for the current kickoff, and the kickoff was outside that horizon at the reference clock or the stored rows are late.",
        "excluded_due_to_status": "Cancelled, abandoned, or postponed fixtures.",
        "pending_provider_result_updates": "Kickoff is before as_of, the fixture is not an eligible regulation result, and the status is not cancelled, abandoned, or postponed.",
        "superseded_after_rescheduling": "A superseded row exists, or an active row is tied to a different scheduled kickoff.",
    }
    return {
        "kind": "weekend_coverage",
        "policy_name": policy_name,
        "window_start": window_start.astimezone(timezone.utc).isoformat(),
        "window_end": window_end.astimezone(timezone.utc).isoformat(),
        "timezone": "Europe/Warsaw",
        "reference_time": None if reference_time is None else reference_time.astimezone(timezone.utc).isoformat(),
        "as_of": (as_of or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat(),
        "provider_requests": PROVIDER_REQUESTS,
        "footystats_called": False,
        "results_invented": False,
        "counts_are_not_a_partition": True,
        "definitions": definitions,
        "target_fixtures": len(selected),
        "valid_completed_outcomes": counts["valid_completed_outcomes"],
        "with_prospective_predictions": counts["with_prospective_predictions"],
        "with_all_four_model_versions": counts["with_all_four_model_versions"],
        "missing_predictions": counts["missing_predictions"],
        "excluded_due_to_timing": counts["excluded_due_to_timing"],
        "excluded_due_to_status": counts["excluded_due_to_status"],
        "pending_provider_result_updates": counts["pending_provider_result_updates"],
        "superseded_after_rescheduling": counts["superseded_after_rescheduling"],
        "completed_fixtures": counts["completed_fixture"],
        "predictions_without_outcomes": counts["predictions_without_outcome"],
        "ineligible_reasons": dict(reasons),
        "model_metrics": _model_metrics(selected, policy_name),
        "fixtures": rows,
    }


def render_weekend_markdown(report: dict[str, Any]) -> str:
    lines = [
        "# Weekend coverage",
        "",
        f"Policy: `{report['policy_name']}`",
        f"Window: {report['window_start']} to {report['window_end']} ({report['timezone']} dates, half-open).",
        f"Provider requests: {report['provider_requests']}. FootyStats called: {report['footystats_called']}.",
        "",
        "Counts can overlap. A fixture with no prediction can also be outside the timing horizon.",
        "",
        "| Count | Value |",
        "| --- | ---: |",
    ]
    for key in (
        "target_fixtures",
        "valid_completed_outcomes",
        "with_prospective_predictions",
        "with_all_four_model_versions",
        "missing_predictions",
        "excluded_due_to_timing",
        "excluded_due_to_status",
        "pending_provider_result_updates",
        "superseded_after_rescheduling",
        "completed_fixtures",
        "predictions_without_outcomes",
    ):
        lines.append(f"| {key} | {report[key]} |")
    lines.extend(["", "## Definitions", ""])
    definitions = report.get("definitions")
    if isinstance(definitions, dict):
        for key, text in definitions.items():
            lines.append(f"- `{key}`: {text}")
    lines.extend(["", "## Fixtures", ""])
    fixtures = report.get("fixtures")
    if isinstance(fixtures, list) and fixtures:
        lines.append("| Match | Competition | Kickoff | Status | Coverage | Outcome |")
        lines.append("| --- | --- | --- | --- | --- | --- |")
        for row in fixtures:
            lines.append(
                f"| {row['home_team']} vs {row['away_team']} | {row['competition']} | {row['kickoff']} | {row['status']} | {row['coverage']} | {row['outcome']} |"
            )
    else:
        lines.append("No target fixtures were stored in this window.")
    lines.append("")
    return "\n".join(lines)


def fetch_weekend_fixtures(engine: Any, *, season_name: str, leagues: list[str], policy_name: str) -> list[dict[str, Any]]:
    """Load stored fixtures. This function does not send a provider request."""
    from sqlalchemy import text

    with engine.connect() as connection:
        match_rows = connection.execute(
            text(
                """
                SELECT
                  m.id::text AS match_id,
                  c.name AS competition,
                  s.name AS season,
                  ht.name AS home_team,
                  at.name AS away_team,
                  m."kickoffTime" AS kickoff,
                  m.status::text AS status,
                  m."homeGoals" AS home_goals,
                  m."awayGoals" AS away_goals,
                  m."scoreSemantics"::text AS score_semantics,
                  o.eligible AS outcome_eligible,
                  o."exclusionReason" AS exclusion_reason,
                  o."homeGoals" AS outcome_home_goals,
                  o."awayGoals" AS outcome_away_goals,
                  o.status::text AS outcome_status
                FROM "Match" m
                JOIN "Team" ht ON ht.id = m."homeTeamId"
                JOIN "Team" at ON at.id = m."awayTeamId"
                JOIN "Season" s ON s.id = m."seasonId"
                JOIN "Competition" c ON c.id = s."competitionId"
                LEFT JOIN "ProspectiveOutcome" o ON o."matchId" = m.id
                WHERE s.name = :season
                  AND c.name = ANY(:leagues)
                """
            ),
            {"season": season_name, "leagues": leagues},
        ).mappings()
        fixtures = [dict(row) for row in match_rows]
        prediction_rows = connection.execute(
            text(
                """
                SELECT
                  p."matchId"::text AS match_id,
                  p."policyName" AS policy_name,
                  p.timing::text AS timing,
                  p."recordStatus"::text AS record_status,
                  p."scheduledKickoffTime" AS scheduled_kickoff,
                  p."actualLeadHours" AS actual_lead_hours,
                  model.name AS model_name,
                  model.version AS model_version,
                  p."homeWinProbability" AS home_win,
                  p."drawProbability" AS draw,
                  p."awayWinProbability" AS away_win,
                  p."createdAt" AS created_at,
                  p."featureSnapshotFingerprint" AS feature_snapshot_fingerprint
                FROM "ProspectivePrediction" p
                JOIN "DeployedModel" model ON model.id = p."deployedModelId"
                WHERE p."policyName" = :policy
                """
            ),
            {"policy": policy_name},
        ).mappings()
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in prediction_rows:
        grouped.setdefault(str(row["match_id"]), []).append(dict(row))
    for fixture in fixtures:
        fixture["predictions"] = grouped.get(str(fixture["match_id"]), [])
    return fixtures


def load_weekend_coverage(
    engine: Any,
    *,
    season_name: str,
    leagues: list[str] | None = None,
    policy_name: str = "manual-daily-v1",
    start_date: date = date(2026, 11, 7),
    end_date: date = date(2026, 11, 8),
    reference_time: datetime | None = None,
    as_of: datetime | None = None,
) -> dict[str, Any]:
    chosen = tuple(leagues or TARGET_LEAGUES)
    window_start, window_end = warsaw_weekend_bounds(start_date, end_date)
    fixtures = fetch_weekend_fixtures(engine, season_name=season_name, leagues=list(chosen), policy_name=policy_name)
    report = build_weekend_coverage(
        fixtures,
        policy_name=policy_name,
        window_start=window_start,
        window_end=window_end,
        reference_time=reference_time,
        as_of=as_of,
        leagues=chosen,
    )
    report["season"] = season_name
    report["provider_requests"] = PROVIDER_REQUESTS
    report["footystats_called"] = False
    return report


def _in_window(fixture: dict[str, Any], start: datetime, end: datetime, leagues: tuple[str, ...]) -> bool:
    if leagues and str(fixture.get("competition")) not in leagues:
        return False
    kickoff = _instant(fixture.get("kickoff"))
    if kickoff is None:
        return False
    return start <= kickoff < end


def _classify_fixture(
    fixture: dict[str, Any],
    *,
    policy_name: str,
    reference_time: datetime | None,
    as_of: datetime,
    expected_versions: tuple[tuple[str, str], ...],
) -> dict[str, Any]:
    kickoff = _instant(fixture.get("kickoff"))
    status = str(fixture.get("status") or "UNKNOWN")
    predictions = [row for row in fixture.get("predictions") or [] if str(row.get("policy_name")) == policy_name]
    outcome_input = {
        "status": fixture.get("outcome_status") or status,
        "home_goals": fixture.get("outcome_home_goals") if "outcome_home_goals" in fixture else fixture.get("home_goals"),
        "away_goals": fixture.get("outcome_away_goals") if "outcome_away_goals" in fixture else fixture.get("away_goals"),
        "score_semantics": fixture.get("score_semantics"),
    }
    if fixture.get("outcome_eligible") is False and fixture.get("exclusion_reason"):
        outcome = {"eligible": False, "exclusion_reason": fixture.get("exclusion_reason"), "result": None}
    else:
        outcome = classify_match_outcome(outcome_input)
    active_current = [
        row
        for row in predictions
        if str(row.get("record_status")) == "ACTIVE"
        and str(row.get("timing")) == "ON_TIME"
        and _same_instant(row.get("scheduled_kickoff"), kickoff)
        and _lead_ok(row.get("actual_lead_hours"))
    ]
    versions = {(str(row.get("model_name")), str(row.get("model_version"))) for row in active_current}
    superseded = any(str(row.get("record_status")) == "SUPERSEDED" for row in predictions) or any(
        str(row.get("record_status")) == "ACTIVE" and not _same_instant(row.get("scheduled_kickoff"), kickoff) for row in predictions
    )
    outside_horizon = False
    if reference_time is not None and kickoff is not None:
        lead_hours = (kickoff - reference_time.astimezone(timezone.utc)).total_seconds() / 3600
        outside_horizon = lead_hours < 6 or lead_hours > 48
    late_only = bool(predictions) and not active_current
    status_excluded = status in {"CANCELLED", "ABANDONED", "POSTPONED"}
    pending_result = (
        kickoff is not None
        and kickoff < as_of.astimezone(timezone.utc)
        and not outcome.get("eligible")
        and not status_excluded
    )
    if versions and all(version in versions for version in expected_versions):
        coverage = "all_four_versions"
    elif active_current:
        coverage = "partial_coverage"
    elif not predictions:
        coverage = "missing_predictions"
    elif superseded and not active_current:
        coverage = "superseded_reschedule"
    else:
        coverage = "timing_excluded"
    flags = {
        "valid_completed_outcomes": bool(outcome.get("eligible")),
        "with_prospective_predictions": bool(predictions),
        "with_all_four_model_versions": coverage == "all_four_versions",
        "missing_predictions": not predictions,
        "excluded_due_to_timing": (not active_current and outside_horizon) or (late_only and not status_excluded),
        "excluded_due_to_status": status_excluded,
        "pending_provider_result_updates": pending_result,
        "superseded_after_rescheduling": superseded,
        "completed_fixture": status == "FINISHED",
        "predictions_without_outcome": bool(predictions) and not bool(outcome.get("eligible")),
    }
    return {
        "flags": flags,
        "row": {
            "match_id": fixture.get("match_id"),
            "competition": fixture.get("competition"),
            "season": fixture.get("season"),
            "home_team": fixture.get("home_team"),
            "away_team": fixture.get("away_team"),
            "kickoff": None if kickoff is None else kickoff.isoformat(),
            "status": status,
            "coverage": coverage,
            "outcome": "eligible" if outcome.get("eligible") else str(outcome.get("exclusion_reason") or "unresolved"),
            "stored_versions": sorted(f"{name} {version}" for name, version in versions),
        },
    }


def _instant(value: object) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    return None


def _same_instant(left: object, right: datetime | None) -> bool:
    current = _instant(left)
    if current is None or right is None:
        return False
    return abs((current - right).total_seconds()) < 1


def _model_metrics(fixtures: list[dict[str, Any]], policy_name: str) -> dict[str, Any]:
    from football_analytics_ml.prospective.per_match import score_prediction
    from football_analytics_ml.prospective.shadow import build_shadow_comparison

    buckets: dict[tuple[str, str], list[tuple[float, float]]] = {}
    predictions: list[dict[str, Any]] = []
    matches: list[dict[str, Any]] = []
    scored_ids: set[str] = set()
    for fixture in fixtures:
        match_id = str(fixture.get("match_id"))
        outcome = classify_match_outcome(
            {
                "status": fixture.get("outcome_status") or fixture.get("status"),
                "home_goals": fixture.get("outcome_home_goals") if "outcome_home_goals" in fixture else fixture.get("home_goals"),
                "away_goals": fixture.get("outcome_away_goals") if "outcome_away_goals" in fixture else fixture.get("away_goals"),
                "score_semantics": fixture.get("score_semantics"),
            }
        )
        if outcome.get("eligible"):
            matches.append(
                {
                    "match_id": match_id,
                    "status": fixture.get("status"),
                    "home_goals": fixture.get("home_goals"),
                    "away_goals": fixture.get("away_goals"),
                    "score_semantics": fixture.get("score_semantics"),
                }
            )
        for row in fixture.get("predictions") or []:
            if str(row.get("policy_name")) != policy_name:
                continue
            if str(row.get("record_status")) != "ACTIVE" or str(row.get("timing")) != "ON_TIME":
                continue
            if row.get("home_win") is None or row.get("draw") is None or row.get("away_win") is None:
                continue
            predictions.append({**row, "match_id": match_id, "origin": "PROSPECTIVE"})
            if not outcome.get("eligible") or outcome.get("result") is None:
                continue
            if row.get("home_win") is None or row.get("draw") is None or row.get("away_win") is None:
                continue
            key = (str(row.get("model_name")), str(row.get("model_version")))
            scored = score_prediction(float(row["home_win"]), float(row["draw"]), float(row["away_win"]), str(outcome["result"]))
            buckets.setdefault(key, []).append((float(scored["log_loss"]), float(scored["brier_score"])))
            scored_ids.add(match_id)
    by_version = []
    for (name, version), values in sorted(buckets.items()):
        by_version.append(
            {
                "model_name": name,
                "model_version": version,
                "matches": len(values),
                "unit": "unique_active_on_time_fixtures_with_an_eligible_outcome",
                "log_loss": sum(item[0] for item in values) / len(values),
                "brier_score": sum(item[1] for item in values) / len(values),
            }
        )
    comparison = build_shadow_comparison(predictions, matches, policy_name=policy_name, tolerance_seconds=120)
    return {
        "status": "AVAILABLE" if by_version else "NOT_AVAILABLE",
        "scored_fixtures": len(scored_ids),
        "by_version": by_version,
        "strict_pairs": [
            {
                "label": pair["label"],
                "completed_matches": pair["completed_matches"],
                "pending_matches": pair["pending_matches"],
                "ineligible_matches": pair["ineligible_matches"],
                "strictly_comparable": pair["strictly_comparable"],
                "log_loss": pair["log_loss"],
                "brier_score": pair["brier_score"],
            }
            for pair in comparison["pairs"]
        ],
    }


def _lead_ok(value: object) -> bool:
    try:
        hours = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return False
    return 6 <= hours <= 48
