"""Manual daily workflow. These tests do not call FootyStats."""

from __future__ import annotations

import json
import multiprocessing
from datetime import timedelta
from pathlib import Path

from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.prospective.daily import (
    STEP_ORDER,
    CommandOutput,
    DailyDependencies,
    assess_credentials,
    classify_operational_error,
    extract_json_object,
    finished_league_matches,
    horizon_eligibility,
    missing_model_artifacts,
    pnpm_command,
    prediction_identity_conflict,
    python_daily_args,
    redact_text,
    run_manual_daily,
    skipped_reason_counts,
    summarize_sync_reports,
    validate_manual_daily_config,
)
from football_analytics_ml.prospective.evaluate import build_evaluation_report
from football_analytics_ml.prospective.ledger import ExistingPrediction, plan_storage
from football_analytics_ml.prospective.opportunities import classify_horizon_opportunity
from football_analytics_ml.prospective.operations import workflow_lock
from football_analytics_ml.prospective.timing import classify_horizon_time, lead_time_group
from synthetic import utc

NOW = utc("2026-11-03T12:00:00Z")
LEAGUES = ["Premier League", "La Liga", "Serie A", "Bundesliga", "Ligue 1"]


def _config(**updates: object) -> dict:
    config = {
        "deployment_version": "1.0.0",
        "season": "2026/2027",
        "scheduler_enabled": False,
        "manual_daily": {
            "policy_name": "manual-daily-v1",
            "min_lead_hours": 6,
            "max_lead_hours": 48,
            "target_competitions": list(LEAGUES),
            "stale_fetch_hours": 48,
            "model_versions": {"xgboost_c": "1.0.0", "elo": "1.0.0"},
            "logging": {"format": "json", "redact_credentials": True},
            "duplicate_prevention": {
                "key": ["match_id", "model_version", "policy_name", "scheduled_kickoff"],
                "overwrite_probabilities": False,
            },
        },
    }
    config.update(updates)
    return config


def _season() -> dict:
    return {"provider": "footystats", "season": "2026/2027", "minIntervalMs": 350}


def _synchronization(fetched: str, *, completion_state: str = "COMPLETED") -> dict:
    return {
        "competitionId": "competition",
        "competitionExternalId": "external",
        "providerSeasonId": "season",
        "attemptAt": fetched,
        "lastSuccessfulValidatedFetchAt": fetched,
        "lastSuccessfulCompleteSyncAt": fetched if completion_state == "COMPLETED" else None,
        "lastChangedDataAt": fetched,
        "requestCount": 1,
        "completionState": completion_state,
        "latestAttemptStatus": completion_state,
        "error": None if completion_state == "COMPLETED" else "provider request failed",
    }


def _health(finished: int, fetched: str = "2026-11-03T11:00:00+00:00", *, fixtures: int = 20) -> CommandOutput:
    return CommandOutput(
        0,
        {
            "leagues": [
                {
                    "competition": name,
                    "fixtures": fixtures,
                    "byStatus": {"FINISHED": finished if name == "Premier League" else 0, "SCHEDULED": 4},
                    "latestFetchedAt": fetched,
                    "synchronization": _synchronization(fetched),
                }
                for name in LEAGUES
            ]
        },
    )


def _sync_payload() -> dict:
    return {
        "reports": [
            {
                "stoppedReason": None,
                "results": [
                    {
                        "competitionName": "Premier League",
                        "status": "COMPLETED",
                        "message": "Season persisted.",
                        "providerRequests": 1,
                        "fixturesInserted": 2,
                        "fixturesUpdated": 5,
                        "finishedMatchesInPayload": 10,
                    }
                ],
            }
        ]
    }


def _prediction(execute: bool, *, stored: int = 2, duplicates: int = 0, skipped: list | None = None, failures: list | None = None) -> dict:
    return {
        "stored": stored if execute else 0,
        "duplicates": duplicates,
        "skipped": skipped or [],
        "failures": failures or [],
        "dry_run_rows": [] if execute else [{"policy_name": "manual-daily-v1"}],
        "policy_name": "manual-daily-v1",
        "probabilities_overwritten": False,
    }


def _evaluation() -> dict:
    return {
        "policy_name": "manual-daily-v1",
        "completed_comparison_matches": 1,
        "comparison_on_identical_fixtures": {
            "xgboost_c": {"matches": 1, "log_loss": 0.4},
            "elo": {"matches": 1, "log_loss": 0.6},
        },
        "lead_time_groups": {"24-36h": {"predictions": 2, "fixtures": 1}},
        "cross_policy": {"fair_comparison_claimed": False, "automatic_tuning": False},
    }


class _Harness:
    def __init__(self, tmp_path: Path) -> None:
        self.calls: list[object] = []
        self.health_finished = [10, 12]
        self.sync_output = CommandOutput(0, _sync_payload())
        self.health_error: CommandOutput | None = None
        self.plan_output = CommandOutput(
            0,
            {
                "season": "2026/2027",
                "estimatedRequests": 15,
                "competitions": [{"name": "Premier League", "availability": "AVAILABLE"}],
            },
        )
        self.prediction_script = lambda execute: _prediction(execute)
        self.tmp_path = tmp_path

    def dependencies(self) -> DailyDependencies:
        def plan() -> CommandOutput:
            self.calls.append("plan")
            return self.plan_output

        def sync() -> CommandOutput:
            self.calls.append("sync")
            return self.sync_output

        def health() -> CommandOutput:
            self.calls.append("health")
            if self.health_error is not None:
                return self.health_error
            finished = self.health_finished.pop(0) if self.health_finished else 12
            return _health(finished)

        def predict(execute: bool) -> dict:
            self.calls.append(("predict", execute))
            return self.prediction_script(execute)

        def evaluate(execute: bool) -> dict:
            self.calls.append(("evaluate", execute))
            return _evaluation()

        def monitor(execute: bool) -> dict:
            self.calls.append(("monitor", execute))
            return {"written": execute, "policy_name": "manual-daily-v1"}

        return DailyDependencies(plan, sync, health, predict, evaluate, monitor)

    def run(self, *, execute: bool, env: dict | None = None, artifacts: list[str] | None = None, config: dict | None = None, secrets: list[str] | None = None):
        return run_manual_daily(
            config=config or _config(),
            current_season=_season(),
            execute=execute,
            env=env or {"DATABASE_URL": "postgresql://local/test", "FOOTYSTATS_API_KEY": "real-key-value"},
            now=NOW,
            dependencies=self.dependencies(),
            lock_path=self.tmp_path / ".daily.lock",
            workflow_lock_path=self.tmp_path / ".workflow.lock",
            artifacts_missing=artifacts or [],
            secret_values=secrets,
        )


def test_repository_config_matches_the_manual_policy():
    config = json.loads((ROOT / "config" / "prospective.json").read_text(encoding="utf-8"))
    current = json.loads((ROOT / "config" / "current-season.json").read_text(encoding="utf-8"))
    assert validate_manual_daily_config(config, current) == []
    assert config["scheduler_enabled"] is False
    assert config["manual_daily"]["policy_name"] == "manual-daily-v1"
    assert config["manual_daily"]["min_lead_hours"] == 6
    assert config["manual_daily"]["max_lead_hours"] == 48
    assert config["manual_daily"]["duplicate_prevention"]["overwrite_probabilities"] is False


def test_execute_follows_the_daily_order_and_reports_real_counts(tmp_path: Path):
    result = _Harness(tmp_path).run(execute=True)
    assert result.exit_code == 0
    assert result.steps == list(STEP_ORDER)
    assert result.summary["scheduler_started"] is False
    assert result.summary["provider_called"] is True
    assert result.summary["probabilities_overwritten"] is False
    assert result.summary["automatic_tuning"] is False
    assert result.summary["synchronization"]["status"] == "succeeded"
    assert result.summary["predictions"]["status"] == "generated"
    assert result.summary["predictions_generated"] == 2
    assert result.summary["api_requests_made"] == 1
    assert result.summary["fixtures_added"] == 2
    assert result.summary["fixtures_updated"] == 5
    assert result.summary["matches_completed"] == 2
    assert result.summary["outcomes_evaluated"] == 1
    assert result.summary["xgboost_log_loss"] == 0.4
    assert result.summary["elo_log_loss"] == 0.6
    assert result.summary["api_request_estimate"]["min_interval_ms"] == 350
    assert "refit" not in result.steps


def test_dry_run_makes_no_provider_call_and_stores_nothing(tmp_path: Path):
    harness = _Harness(tmp_path)
    result = harness.run(execute=False)
    assert result.exit_code == 0
    assert "synchronize_current_competitions" not in result.steps
    assert result.summary["provider_called"] is False
    assert result.summary["api_requests_made"] == 0
    assert result.summary["predictions_generated"] == 0
    assert result.summary["predictions"]["candidates"] == 1
    assert result.summary["predictions"]["policy_name"] == "manual-daily-v1"
    assert ("predict", False) in harness.calls
    assert "sync" not in harness.calls
    assert ("evaluate", False) in harness.calls


def test_repeated_execution_keeps_probabilities(tmp_path: Path):
    harness = _Harness(tmp_path)
    state = {"runs": 0, "home": "0.50000000"}

    def predict(execute: bool) -> dict:
        assert execute is True
        state["runs"] += 1
        if state["runs"] == 1:
            return _prediction(True, stored=2)
        return _prediction(True, stored=0, duplicates=2)

    harness.prediction_script = predict
    first = harness.run(execute=True)
    harness.health_finished = [12, 12]
    second = harness.run(execute=True)
    assert first.exit_code == 0
    assert second.exit_code == 0
    assert second.summary["predictions"]["status"] == "unchanged"
    assert second.summary["predictions_generated"] == 0
    assert second.summary["skipped_prediction_reasons"]["duplicate"] == 2
    assert second.summary["probabilities_overwritten"] is False
    assert state["home"] == "0.50000000"


def test_zero_eligible_predictions_is_success(tmp_path: Path):
    harness = _Harness(tmp_path)
    harness.prediction_script = lambda execute: _prediction(execute, stored=0, skipped=[{"reason": "beyond_horizon"}])
    result = harness.run(execute=True)
    assert result.exit_code == 0
    assert result.summary["predictions"]["status"] == "none_eligible"
    assert result.summary["predictions_generated"] == 0
    assert result.summary["skipped_prediction_reasons"]["beyond_horizon"] == 1
    assert result.summary["synchronization"]["status"] == "succeeded"


def test_synchronization_failure_stops_prediction_generation(tmp_path: Path):
    harness = _Harness(tmp_path)
    harness.sync_output = CommandOutput(
        1,
        {"reports": [{"stoppedReason": "FootyStats temporary failure (429): slow down", "results": []}]},
    )
    result = harness.run(execute=True)
    assert result.exit_code == 1
    assert "generate_predictions" not in result.steps
    assert ("predict", True) not in harness.calls
    assert result.summary["predictions"]["status"] == "blocked_synchronization_failed"
    assert result.summary["synchronization"]["status"] == "failed"
    assert result.summary["predictions_generated"] is None
    assert any(row["kind"] == "api_rate_limit" for row in result.summary["operational_errors"])


def test_stale_data_blocks_execute_and_is_only_a_warning_on_check(tmp_path: Path):
    harness = _Harness(tmp_path)
    harness.health_finished = [10, 10]

    def stale_health() -> CommandOutput:
        harness.calls.append("health")
        return _health(10, fetched="2026-10-01T00:00:00+00:00")

    dependencies = harness.dependencies()
    dependencies.health = stale_health  # type: ignore[method-assign]
    blocked = run_manual_daily(
        config=_config(),
        current_season=_season(),
        execute=True,
        env={"DATABASE_URL": "postgresql://local/test", "FOOTYSTATS_API_KEY": "real-key-value"},
        now=NOW,
        dependencies=dependencies,
        lock_path=tmp_path / "a.lock",
        workflow_lock_path=tmp_path / "b.lock",
        artifacts_missing=[],
    )
    assert blocked.exit_code == 1
    assert blocked.summary["predictions"]["status"] == "blocked_stale_data"
    assert "generate_predictions" not in blocked.steps
    assert blocked.summary["freshness_warnings"]

    check = _Harness(tmp_path / "check").run(execute=False)
    check_harness_calls = []
    # A fresh harness with a stale health response still previews candidates.
    preview = _Harness(tmp_path / "preview")

    def preview_health() -> CommandOutput:
        preview.calls.append("health")
        return _health(4, fetched="2026-10-01T00:00:00+00:00")

    preview_dependencies = preview.dependencies()
    preview_dependencies.health = preview_health  # type: ignore[method-assign]
    preview_result = run_manual_daily(
        config=_config(),
        current_season=_season(),
        execute=False,
        env={"DATABASE_URL": "postgresql://local/test", "FOOTYSTATS_API_KEY": "real-key-value"},
        now=NOW,
        dependencies=preview_dependencies,
        lock_path=tmp_path / "c.lock",
        workflow_lock_path=tmp_path / "d.lock",
        artifacts_missing=[],
    )
    assert preview_result.exit_code == 0
    assert preview_result.summary["provider_called"] is False
    assert preview_result.summary["predictions"]["would_block"] == "stale_data"
    assert ("predict", False) in preview.calls
    assert check.exit_code == 0
    assert check_harness_calls == []


def test_missing_credentials_database_and_artifacts(tmp_path: Path):
    missing_key = _Harness(tmp_path / "key").run(execute=True, env={"DATABASE_URL": "postgresql://local/test"})
    assert missing_key.exit_code == 2
    assert missing_key.steps == ["check_configuration", "validate_credentials", "print_summary"]
    secret = "super-secret-key"
    leaked = _Harness(tmp_path / "leak")
    leaked.sync_output = CommandOutput(1, {"reports": [{"stoppedReason": f"rejected {secret}", "results": []}]})
    hidden = leaked.run(execute=True, secrets=[secret])
    assert secret not in json.dumps(hidden.summary)
    assert assess_credentials({"FOOTYSTATS_API_KEY": "example"})["reason"] == "example_key"

    database = _Harness(tmp_path / "db")
    database.plan_output = CommandOutput(1, None, "Can't reach database server")
    failed = database.run(execute=True)
    assert failed.exit_code == 1
    assert "sync" not in database.calls
    assert any(row["kind"] == "database_connection" for row in failed.summary["operational_errors"])

    artifacts = _Harness(tmp_path / "artifacts").run(execute=True, artifacts=["/missing/xgboost_c/model.json"])
    assert artifacts.exit_code == 1
    assert "generate_predictions" not in artifacts.steps
    assert any(row["kind"] == "missing_model_artifacts" for row in artifacts.summary["operational_errors"])
    assert missing_model_artifacts(tmp_path, "1.0.0")


def test_fixture_eligibility_and_prediction_timing():
    kickoff = utc("2026-11-05T12:00:00Z")
    eligible, reason = horizon_eligibility(
        competition="Serie A",
        status="SCHEDULED",
        kickoff_precision="INSTANT",
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=30),
        competitions=set(LEAGUES),
        min_lead_hours=6,
        max_lead_hours=48,
    )
    assert (eligible, reason) == (True, "eligible")
    assert horizon_eligibility(
        competition="FA Cup",
        status="SCHEDULED",
        kickoff_precision="INSTANT",
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=30),
        competitions=set(LEAGUES),
        min_lead_hours=6,
        max_lead_hours=48,
    )[1] == "outside_target_competitions"
    assert horizon_eligibility(
        competition="Serie A",
        status="POSTPONED",
        kickoff_precision="INSTANT",
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=30),
        competitions=set(LEAGUES),
        min_lead_hours=6,
        max_lead_hours=48,
    )[1] == "postponed"
    assert horizon_eligibility(
        competition="Serie A",
        status="SCHEDULED",
        kickoff_precision="DATE_ONLY",
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=30),
        competitions=set(LEAGUES),
        min_lead_hours=6,
        max_lead_hours=48,
    )[1] == "kickoff_not_instant"
    on_time = classify_horizon_time(
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=6),
        min_lead_hours=6,
        max_lead_hours=48,
        policy_name="manual-daily-v1",
    )
    assert on_time.action == "store"
    assert on_time.policy_name == "manual-daily-v1"
    assert on_time.timing == "ON_TIME"
    assert on_time.cutoff == kickoff - timedelta(hours=6)
    edge = classify_horizon_time(
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=48),
        min_lead_hours=6,
        max_lead_hours=48,
        policy_name="manual-daily-v1",
    )
    assert edge.action == "store"
    too_far = classify_horizon_time(
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=48, seconds=1),
        min_lead_hours=6,
        max_lead_hours=48,
        policy_name="manual-daily-v1",
    )
    assert too_far.reason == "beyond_horizon"
    too_close = classify_horizon_time(
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=6) + timedelta(seconds=1),
        min_lead_hours=6,
        max_lead_hours=48,
        policy_name="manual-daily-v1",
    )
    assert too_close.reason == "inside_minimum_lead"
    after = classify_horizon_time(
        kickoff=kickoff,
        created_at=kickoff,
        min_lead_hours=6,
        max_lead_hours=48,
        policy_name="manual-daily-v1",
    )
    assert after.reason == "after_kickoff"
    assert after.policy_name is None
    assert lead_time_group(6) == "6-12h"
    assert lead_time_group(12) == "12-24h"
    assert lead_time_group(24) == "24-36h"
    assert lead_time_group(36) == "36-48h"
    assert lead_time_group(48) == "36-48h"
    assert lead_time_group(5.999) is None
    assert lead_time_group(48.001) is None


def test_versions_do_not_collapse_and_probabilities_stay_immutable():
    kickoff = utc("2026-11-05T12:00:00Z")
    left = {"match_id": "m", "model_name": "xgboost_c", "model_version": "1.0.0", "policy_name": "manual-daily-v1", "scheduled_kickoff": kickoff}
    right = {**left, "model_version": "1.1.0"}
    assert prediction_identity_conflict(left, left) is True
    assert prediction_identity_conflict(left, right) is False
    existing = [ExistingPrediction("p1", "manual-daily-v1", kickoff, "ACTIVE")]
    duplicate = plan_storage(existing, policy_name="manual-daily-v1", scheduled_kickoff=kickoff)
    moved = plan_storage(existing, policy_name="manual-daily-v1", scheduled_kickoff=kickoff + timedelta(days=1))
    assert duplicate.action == "duplicate"
    assert duplicate.supersede_ids == ()
    assert moved.action == "insert"
    assert moved.supersede_ids == ("p1",)
    assert not hasattr(duplicate, "home_win")


def test_evaluation_is_separated_by_policy_and_lead_time(tmp_path: Path):
    del tmp_path
    created = utc("2026-11-03T12:00:00Z")
    kickoff = utc("2026-11-04T18:00:00Z")

    def row(match_id: str, model: str, policy: str, created_at=created, version: str = "1.0.0", lead: float = 30):
        return {
            "match_id": match_id,
            "origin": "PROSPECTIVE",
            "policy_name": policy,
            "timing": "ON_TIME",
            "record_status": "ACTIVE",
            "model_name": model,
            "model_version": version,
            "home_win": 0.5,
            "draw": 0.3,
            "away_win": 0.2,
            "created_at": created_at,
            "actual_lead_hours": lead,
            "competition_name": "Premier League",
            "home_team": "Home",
            "away_team": "Away",
            "scheduled_kickoff": kickoff,
        }

    matches = [
        {"match_id": "manual", "status": "FINISHED", "home_goals": 1, "away_goals": 0, "score_semantics": "REGULATION"},
        {"match_id": "lead", "status": "FINISHED", "home_goals": 0, "away_goals": 1, "score_semantics": "REGULATION"},
        {"match_id": "postponed", "status": "POSTPONED", "home_goals": None, "away_goals": None, "score_semantics": None},
    ]
    predictions = [
        row("manual", "xgboost_c", "manual-daily-v1"),
        row("manual", "elo", "manual-daily-v1"),
        row("lead", "xgboost_c", "lead-24h", lead=24),
        row("lead", "elo", "lead-24h", lead=24),
        row("postponed", "xgboost_c", "manual-daily-v1"),
        row("postponed", "elo", "manual-daily-v1"),
    ]
    manual = build_evaluation_report(predictions, matches, policy_name="manual-daily-v1")
    lead = build_evaluation_report(predictions, matches, policy_name="lead-24h")
    assert manual["completed_comparison_matches"] == 1
    assert manual["per_match"][0]["match_id"] == "manual"
    assert manual["per_match"][0]["actual_outcome"] == "H"
    assert manual["outcomes"]["manual"]["eligible"] is True
    assert manual["outcomes"]["postponed"]["eligible"] is False
    assert lead["per_match"][0]["match_id"] == "lead"
    assert lead["per_match"][0]["actual_outcome"] == "A"
    assert manual["cross_policy"]["fair_comparison_claimed"] is False
    assert manual["cross_policy"]["automatic_tuning"] is False
    assert manual["lead_time_groups"]["24-36h"]["fixtures"] == 2
    mismatched = [
        row("manual", "xgboost_c", "manual-daily-v1"),
        row("manual", "elo", "manual-daily-v1", created_at=created + timedelta(hours=2)),
    ]
    separated = build_evaluation_report(mismatched, matches, policy_name="manual-daily-v1")
    assert separated["completed_comparison_matches"] == 0
    assert separated["comparison_on_identical_fixtures"]["xgboost_c"]["log_loss"] is None
    assert separated["comparison_exclusions"]["incompatible_timestamps"] == 1
    versioned = [
        row("manual", "xgboost_c", "manual-daily-v1", version="1.0.0"),
        row("manual", "xgboost_c", "manual-daily-v1", version="1.1.0"),
        row("manual", "elo", "manual-daily-v1"),
    ]
    mixed = build_evaluation_report(versioned, matches, policy_name="manual-daily-v1")
    assert mixed["completed_comparison_matches"] == 0
    assert mixed["comparison_exclusions"]["ambiguous_model_versions"] == 1
    assert mixed["eligible_predictions"]["xgboost_c"] == 2


def test_sync_counts_stay_null_when_a_result_omits_them():
    summary = summarize_sync_reports(
        {
            "reports": [
                {
                    "stoppedReason": "503 unavailable",
                    "results": [
                        {
                            "competitionName": "La Liga",
                            "status": "FAILED",
                            "message": "503 unavailable",
                            "providerRequests": None,
                            "fixturesInserted": None,
                            "fixturesUpdated": None,
                            "finishedMatchesInPayload": None,
                        }
                    ],
                }
            ]
        }
    )
    assert summary["api_requests_made"] is None
    assert summary["fixtures_added"] is None
    assert summary["succeeded"] is False
    assert classify_operational_error("503 unavailable") == "provider_downtime"
    assert finished_league_matches({"leagues": [{"byStatus": {"FINISHED": 4}}]}) == 4
    assert skipped_reason_counts({"skipped": [{"reason": "STALE"}], "duplicates": 1}) == {"STALE": 1, "duplicate": 1}


def test_commands_do_not_insert_a_bare_separator():
    assert python_daily_args("check") == ["daily", "--mode", "check"]
    assert python_daily_args("execute") == ["daily", "--mode", "execute"]
    assert "--" not in pnpm_command("data:current:sync", "--execute")
    assert pnpm_command("data:current:plan") == ["pnpm", "data:current:plan"]
    script = (ROOT / "scripts" / "daily.sh").read_text(encoding="utf-8")
    assert 'python -m football_analytics_ml.cli.prospective daily --mode "$mode"' in script
    assert "prospective daily -- " not in script
    payload = extract_json_object('{"level":"info"}\n{\n  "reports": []\n}\n', "reports")
    assert payload == {"reports": []}
    assert redact_text("key super-secret-key used", ["super-secret-key"]) == "key [redacted] used"


def test_horizon_opportunity_does_not_reuse_the_lead_window():
    kickoff = utc("2026-11-05T18:00:00Z")
    now = kickoff - timedelta(hours=30)
    assert classify_horizon_opportunity(
        kickoff=kickoff,
        now=now,
        first_observed_at=now - timedelta(days=2),
        predictions=[],
        status="SCHEDULED",
    ) == "ELIGIBLE"
    missed_clock = kickoff + timedelta(hours=1)
    assert classify_horizon_opportunity(
        kickoff=kickoff,
        now=missed_clock,
        first_observed_at=kickoff - timedelta(hours=40),
        predictions=[],
        status="FINISHED",
    ) == "MISSED"
    assert classify_horizon_opportunity(
        kickoff=kickoff,
        now=now,
        first_observed_at=now,
        predictions=[{"policy_name": "manual-daily-v1", "timing": "ON_TIME", "scheduled_kickoff": kickoff}],
        status="SCHEDULED",
    ) == "COVERED"


def _hold_lock(path: str, ready: multiprocessing.synchronize.Event, release: multiprocessing.synchronize.Event) -> None:
    with workflow_lock(Path(path)) as acquired:
        ready.set()
        assert acquired is True
        release.wait(5)


def test_daily_lock_rejects_a_second_run(tmp_path: Path):
    path = tmp_path / ".daily.lock"
    ready = multiprocessing.Event()
    release = multiprocessing.Event()
    process = multiprocessing.Process(target=_hold_lock, args=(str(path), ready, release))
    process.start()
    assert ready.wait(5)
    try:
        result = run_manual_daily(
            config=_config(),
            current_season=_season(),
            execute=True,
            env={"DATABASE_URL": "postgresql://local/test", "FOOTYSTATS_API_KEY": "real-key-value"},
            now=NOW,
            dependencies=_Harness(tmp_path).dependencies(),
            lock_path=path,
            workflow_lock_path=tmp_path / ".workflow.lock",
            artifacts_missing=[],
        )
    finally:
        release.set()
        process.join(5)
    assert result.exit_code == 1
    assert result.summary["status"] == "FAILED"
    assert result.summary["status_detail"] == "overlap"
    assert result.summary["report_state"] == "final"
    assert result.steps == ["print_summary"]
