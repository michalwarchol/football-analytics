"""Regression tests for prospective freshness and daily finalization.

These tests do not call FootyStats and do not write the production ledger.
"""

from __future__ import annotations

import json
from datetime import timedelta
from pathlib import Path

import pytest

from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.prospective.daily import (
    CommandOutput,
    assess_league_freshness,
    freshness_age_hours,
    horizon_eligibility,
    run_manual_daily,
)
from football_analytics_ml.prospective.freshness import assess_freshness
from football_analytics_ml.prospective.ledger import ExistingPrediction, plan_storage
from football_analytics_ml.prospective.predict import _model_jobs
from football_analytics_ml.prospective.refit import assert_shadow_label
from football_analytics_ml.prospective.roles import PRIMARY_VERSION, SHADOW_VERSION
from football_analytics_ml.prospective.shadow import build_shadow_comparison
from football_analytics_ml.prospective.timing import authentic_created_at, classify_horizon_time
from football_analytics_ml.prospective.upcoming import operator_recommendation
from synthetic import utc

from test_daily_workflow import (  # type: ignore[import-not-found]
    LEAGUES,
    _Harness,
    _config,
    _health,
    _season,
    _synchronization,
)

GENERATED_AT = "2026-11-05T11:10:04.475244+00:00"
OBSERVATION_FETCHED_AT = {
    "Premier League": "2026-11-05T11:10:10.673000+00:00",
    "La Liga": "2026-11-02T22:54:08.982000+00:00",
    "Serie A": "2026-11-02T22:54:14.351000+00:00",
    "Bundesliga": "2026-11-02T22:54:06.831000+00:00",
    "Ligue 1": "2026-11-05T11:10:09.533000+00:00",
}
COMPLETE_SYNC_AT = {
    "Premier League": "2026-11-05T11:10:12.862000+00:00",
    "La Liga": "2026-11-05T11:10:09.523000+00:00",
    "Serie A": "2026-11-05T11:10:14.084000+00:00",
    "Bundesliga": "2026-11-05T11:10:07.714000+00:00",
    "Ligue 1": "2026-11-05T11:10:10.662000+00:00",
}


def _league(name: str, *, observation: str, sync: str | None, fixtures: int = 20) -> dict:
    synchronization = _synchronization(sync or observation)
    if sync is None:
        synchronization["lastSuccessfulCompleteSyncAt"] = None
        synchronization["lastSuccessfulValidatedFetchAt"] = None
        synchronization["completionState"] = "MISSING"
    else:
        synchronization["lastSuccessfulCompleteSyncAt"] = sync
        synchronization["lastSuccessfulValidatedFetchAt"] = sync
    synchronization["lastChangedDataAt"] = observation
    return {
        "competition": name,
        "fixtures": fixtures,
        "latestFetchedAt": observation,
        "synchronization": synchronization,
    }


def _health_from(rows: list[dict]) -> dict:
    return {"leagues": rows}


def test_november_5_observation_clock_blocks_and_checkpoint_clock_does_not():
    reference = utc(GENERATED_AT)
    artifact = ROOT / "services" / "ml" / "artifacts" / "prospective" / "reports" / "daily-run-20261105T111025Z.json"
    if artifact.is_file():
        report = json.loads(artifact.read_text(encoding="utf-8"))
        assert report["status"] == "running"
        assert report["freshness"]["allows_prediction"] is False
        assert report["predictions"]["status"] == "blocked_stale_data"
        assert report["next_recommended_manual_run"]["action"] == "run_now"
        assert report["freshness"]["age_hours"]["La Liga"] > 60
        assert report["freshness"]["age_hours"]["Premier League"] < 0

    observation_only = assess_league_freshness(
        _health_from([_league(name, observation=OBSERVATION_FETCHED_AT[name], sync=None) for name in LEAGUES]),
        now=reference,
        stale_hours=48,
        competitions=list(LEAGUES),
    )
    assert observation_only["allows_prediction"] is False
    assert set(observation_only["age_hours"]) == set()

    checked = assess_league_freshness(
        _health_from(
            [_league(name, observation=OBSERVATION_FETCHED_AT[name], sync=COMPLETE_SYNC_AT[name]) for name in LEAGUES]
        ),
        now=reference,
        stale_hours=48,
        competitions=list(LEAGUES),
    )
    assert checked["allows_prediction"] is True
    assert checked["status"] == "RECENT"
    assert checked["age_hours"]["La Liga"] == 0
    assert checked["clock_adjustments"]
    assert all(row["reason"] == "recent" for row in checked["competitions"].values())
    assert checked["competitions"]["La Liga"]["changed_data_at"] == OBSERVATION_FETCHED_AT["La Liga"]
    assert checked["competitions"]["La Liga"]["timestamp_source"] == "last_successful_complete_sync"


def test_freshness_age_handles_order_utc_and_clock_skew():
    reference = utc("2026-11-05T11:10:04+00:00")
    small = freshness_age_hours(reference, utc("2026-11-05T11:10:10+00:00"))
    assert small == {"age_hours": 0.0, "anomaly": "within_clock_order_tolerance"}
    warsaw_equivalent = freshness_age_hours(reference, utc("2026-11-05T12:10:04+01:00"))
    assert warsaw_equivalent["age_hours"] == 0
    assert warsaw_equivalent["anomaly"] is None
    future = freshness_age_hours(reference, reference + timedelta(hours=3))
    assert future["anomaly"] == "clock_skew"
    assert future["age_hours"] < -2
    naive_reference = reference.replace(tzinfo=None)
    with pytest.raises(ValueError, match="timezone-aware"):
        freshness_age_hours(naive_reference, reference)
    skewed = assess_league_freshness(
        _health_from([_league(name, observation=OBSERVATION_FETCHED_AT[name], sync="2026-11-05T15:10:04+00:00") for name in LEAGUES]),
        now=reference,
        stale_hours=48,
        competitions=list(LEAGUES),
    )
    assert skewed["allows_prediction"] is False
    assert skewed["anomalies"]
    assert "clock" in skewed["warnings"][0].lower()


def test_missing_current_season_sync_blocks_even_when_observations_exist():
    recent_observation = "2026-11-05T11:00:00+00:00"
    missing = assess_league_freshness(
        _health_from([_league(name, observation=recent_observation, sync=None, fixtures=0 if name == "Serie A" else 10) for name in LEAGUES]),
        now=utc("2026-11-05T12:00:00+00:00"),
        stale_hours=48,
        competitions=list(LEAGUES),
    )
    assert missing["allows_prediction"] is False
    assert all(row["reason"] == "missing_complete_synchronization" for row in missing["competitions"].values())


def test_historical_provenance_stays_unverified_and_post_cutoff_observations_block():
    created = utc("2026-11-05T12:00:00+00:00")
    decision = assess_freshness(
        kickoff_precision="INSTANT",
        unverified_history=True,
        unknown_publication=False,
        missing_history=False,
        schema_error=None,
        latest_target_fetch=created - timedelta(hours=1),
        created_at=created,
        stale_fetch_hours=48,
        block_on_unverified_history=False,
    )
    assert decision.historical_provenance == "UNVERIFIED"
    assert decision.status == "UNVERIFIED"
    assert decision.blocked is False
    blocked = assess_freshness(
        kickoff_precision="INSTANT",
        unverified_history=False,
        unknown_publication=False,
        missing_history=False,
        schema_error=None,
        latest_target_fetch=created + timedelta(minutes=5),
        created_at=created,
        stale_fetch_hours=48,
        block_on_unverified_history=False,
        block_on_post_cutoff_observation=True,
    )
    assert blocked.blocked is True
    assert blocked.status == "BLOCKED"


def test_daily_statuses_and_recommendations(tmp_path: Path):
    completed = _Harness(tmp_path / "ok").run(execute=True)
    assert completed.exit_code == 0
    assert completed.summary["status"] == "COMPLETED"
    assert completed.summary["report_state"] == "final"
    assert completed.summary["stages"]["synchronization"] == "SUCCESS"
    assert completed.summary["stages"]["prediction"] == "COMPLETED"

    failed = _Harness(tmp_path / "fail")
    failed.sync_output = CommandOutput(1, {"reports": [{"stoppedReason": "FootyStats temporary failure (429): slow down", "results": []}]})
    failed_result = failed.run(execute=True)
    assert failed_result.exit_code == 1
    assert failed_result.summary["status"] == "FAILED"
    assert failed_result.summary["report_state"] == "final"
    assert failed_result.summary["stages"]["synchronization"] == "FAILED"
    assert failed_result.summary["predictions"]["status"] == "blocked_synchronization_failed"

    blocked = _Harness(tmp_path / "stale")

    def stale_health() -> CommandOutput:
        return _health(10, fetched="2026-10-01T00:00:00+00:00")

    dependencies = blocked.dependencies()
    dependencies.health = stale_health  # type: ignore[method-assign]
    blocked_result = run_manual_daily(
        config=_config(),
        current_season=_season(),
        execute=True,
        env={"DATABASE_URL": "postgresql://local/test", "FOOTYSTATS_API_KEY": "real-key-value"},
        now=utc("2026-11-05T12:00:00+00:00"),
        dependencies=dependencies,
        lock_path=tmp_path / "stale.lock",
        workflow_lock_path=tmp_path / "stale.workflow.lock",
        artifacts_missing=[],
    )
    assert blocked_result.exit_code == 1
    assert blocked_result.summary["status"] == "BLOCKED"
    assert blocked_result.summary["stages"] == {"synchronization": "SUCCESS", "prediction": "BLOCKED"}
    assert blocked_result.summary["report_state"] == "final"
    assert blocked_result.summary["monitoring"]["written"] is True
    recommendation = operator_recommendation(
        fixture_recommendation={"action": "run_now", "message": "Eligible fixtures exist now."},
        freshness=blocked_result.summary["freshness"],
        synchronization=blocked_result.summary["synchronization"],
    )
    assert recommendation["action"] == "inspect_freshness_timestamps"
    assert recommendation["predictions_can_be_generated"] is False
    assert recommendation["synchronization_succeeded"] is True
    assert "Do not repeat pnpm daily" in recommendation["message"]
    assert "La Liga" in recommendation["message"]
    assert recommendation["timestamps_used"]


def test_prediction_eligibility_uses_the_supplied_clock_and_refuses_backdating():
    now = utc("2026-11-05T12:34:00+00:00")
    kickoff = utc("2026-11-06T20:00:00+00:00")
    created = authentic_created_at(None, now)
    eligible, reason = horizon_eligibility(
        competition="Premier League",
        status="SCHEDULED",
        kickoff_precision="INSTANT",
        kickoff=kickoff,
        created_at=created,
        competitions=set(LEAGUES),
        min_lead_hours=6,
        max_lead_hours=48,
    )
    assert (eligible, reason) == (True, "eligible")
    too_close, close_reason = horizon_eligibility(
        competition="Premier League",
        status="SCHEDULED",
        kickoff_precision="INSTANT",
        kickoff=now + timedelta(hours=5),
        created_at=now,
        competitions=set(LEAGUES),
        min_lead_hours=6,
        max_lead_hours=48,
    )
    assert too_close is False
    assert close_reason == "inside_minimum_lead"
    with pytest.raises(ValueError, match="backdate"):
        authentic_created_at(now - timedelta(hours=2), now)


def test_shadow_preparation_pairs_four_versions_without_writing_predictions():
    now = utc("2026-11-05T12:34:00+00:00")
    created = authentic_created_at(None, now)
    kickoff = created + timedelta(hours=30)
    decision = classify_horizon_time(
        kickoff=kickoff,
        created_at=created,
        min_lead_hours=6,
        max_lead_hours=48,
        policy_name="manual-daily-v1",
    )
    assert decision.action == "store"
    assert decision.cutoff == created
    jobs = _model_jobs(
        {
            "models": {
                "xgboost_c": {"version": PRIMARY_VERSION, "feature_schema_version": "xgboost-c"},
                "elo": {"version": PRIMARY_VERSION, "feature_schema_version": "elo"},
            }
        },
        {"xgboost_c": Path("primary-xgboost"), "elo": Path("primary-elo")},
        {
            "dirs": {"xgboost_c": Path("shadow-xgboost"), "elo": Path("shadow-elo")},
            "models": {
                "xgboost_c": {"version": SHADOW_VERSION, "feature_schema_version": "xgboost-c"},
                "elo": {"version": SHADOW_VERSION, "feature_schema_version": "elo"},
            },
        },
    )
    assert [(role, name, spec["version"]) for role, name, _path, spec in jobs] == [
        ("PRIMARY", "xgboost_c", "1.0.0"),
        ("PRIMARY", "elo", "1.0.0"),
        ("SHADOW", "xgboost_c", "1.1.0"),
        ("SHADOW", "elo", "1.1.0"),
    ]
    schemas = {(name, spec["feature_schema_version"]) for _role, name, _path, spec in jobs}
    assert ("xgboost_c", "xgboost-c") in schemas
    assert ("elo", "elo") in schemas
    rows = []
    for role, name, _path, spec in jobs:
        family = "xgboost" if name == "xgboost_c" else "elo"
        rows.append(
            {
                "match_id": "synthetic-fixture",
                "origin": "PROSPECTIVE",
                "policy_name": "manual-daily-v1",
                "timing": "ON_TIME",
                "record_status": "ACTIVE",
                "model_name": name,
                "model_version": spec["version"],
                "prediction_role": role,
                "home_win": 0.45,
                "draw": 0.25,
                "away_win": 0.30,
                "created_at": created,
                "actual_lead_hours": 30,
                "competition_name": "Premier League",
                "feature_snapshot_fingerprint": family,
                "feature_cutoff": decision.cutoff,
            }
        )
    assert len({row["created_at"] for row in rows}) == 1
    assert len({row["feature_cutoff"] for row in rows}) == 1
    assert_shadow_label("PROSPECTIVE", SHADOW_VERSION, created, created)
    with pytest.raises(RuntimeError, match="retrospective"):
        assert_shadow_label("RETROSPECTIVE", SHADOW_VERSION, created, created)
    with pytest.raises(RuntimeError, match="backdated"):
        assert_shadow_label("PROSPECTIVE", SHADOW_VERSION, created - timedelta(minutes=1), created)
    report = build_shadow_comparison(
        rows,
        [
            {
                "match_id": "synthetic-fixture",
                "status": "FINISHED",
                "home_goals": 1,
                "away_goals": 0,
                "score_semantics": "REGULATION",
            }
        ],
        policy_name="manual-daily-v1",
        now=now,
    )
    by_label = {pair["label"]: pair for pair in report["pairs"]}
    assert by_label["xgboost_c 1.0.0 vs xgboost_c 1.1.0"]["completed_matches"] == 1
    assert by_label["elo 1.0.0 vs elo 1.1.0"]["completed_matches"] == 1
    assert by_label["xgboost_c 1.1.0 vs elo 1.1.0"]["limited_comparisons"] == 0
    assert by_label["xgboost_c 1.1.0 vs elo 1.1.0"]["completed_matches"] == 0
    assert by_label["xgboost_c 1.1.0 vs elo 1.1.0"]["cross_family_snapshot_differences"] == 1
    assert by_label["xgboost_c 1.1.0 vs elo 1.1.0"]["reported_log_loss"]["left"] is not None
    assert by_label["xgboost_c 1.1.0 vs elo 1.1.0"]["strictly_comparable"] is False
    assert report["automatic_promotion"] is False
    for version in (PRIMARY_VERSION, SHADOW_VERSION):
        for name in ("xgboost_c", "elo"):
            identity = f"{name}-{version}"
            assert plan_storage([], policy_name="manual-daily-v1", scheduled_kickoff=kickoff).action == "insert"
            duplicate = plan_storage(
                [ExistingPrediction(identity, "manual-daily-v1", kickoff, "ACTIVE")],
                policy_name="manual-daily-v1",
                scheduled_kickoff=kickoff,
            )
            assert duplicate.action == "duplicate"
            moved = plan_storage(
                [ExistingPrediction(identity, "manual-daily-v1", kickoff - timedelta(days=1), "ACTIVE")],
                policy_name="manual-daily-v1",
                scheduled_kickoff=kickoff,
            )
            assert moved.action == "insert"
            assert moved.supersede_ids == (identity,)
