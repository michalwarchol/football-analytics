"""Phase 5.2 refit, shadow comparison, and daily eligibility.

These tests use synthetic rows. They do not call FootyStats or promote a model.
"""

from __future__ import annotations

import json
from datetime import timedelta
from pathlib import Path

import pandas as pd
import pytest

from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.features.elo import EloEngine, EloMatch, EloTarget
from football_analytics_ml.prospective.coupe import investigate_coupe_de_france
from football_analytics_ml.prospective.daily import (
    CommandOutput,
    DailyDependencies,
    run_manual_daily,
)
from football_analytics_ml.prospective.ledger import ExistingPrediction, plan_storage
from football_analytics_ml.prospective.production_refit import frozen_xgboost_parameters, select_refit_rows
from football_analytics_ml.prospective.roles import default_roles, promote_model, rollback_models
from football_analytics_ml.prospective.shadow import build_shadow_comparison
from football_analytics_ml.prospective.skip_reasons import category_counts, skip_category
from football_analytics_ml.prospective.upcoming import build_upcoming_report
from synthetic import utc

CONFIG = json.loads((ROOT / "config" / "prospective.json").read_text(encoding="utf-8"))


def _frame(rows: list[dict[str, object]]) -> pd.DataFrame:
    return pd.DataFrame(rows)


def _match(**overrides: object) -> dict[str, object]:
    kickoff = utc("2020-08-01T15:00:00Z")
    row: dict[str, object] = {
        "match_id": "m1",
        "season_name": "2020/2021",
        "competition_id": "league",
        "competition_name": "Premier League",
        "home_team_id": "home",
        "away_team_id": "away",
        "match_result": "H",
        "home_goals": 1,
        "away_goals": 0,
        "kickoff_time": kickoff,
        "prediction_cutoff": kickoff - timedelta(hours=24),
        "elo_difference": 10.0,
    }
    row.update(overrides)
    return row


def test_training_rows_stop_before_2026_2027_and_keep_point_in_time_order():
    kickoff = utc("2024-09-01T15:00:00Z")
    later = utc("2025-05-01T15:00:00Z")
    frame = _frame(
        [
            _match(match_id="later", kickoff_time=later, prediction_cutoff=later - timedelta(hours=6), season_name="2024/2025"),
            _match(match_id="current", season_name="2026/2027", kickoff_time=utc("2026-08-01T15:00:00Z")),
            _match(match_id="earlier", kickoff_time=kickoff, prediction_cutoff=kickoff - timedelta(hours=6)),
            _match(match_id="cancelled", match_result="CANCELLED"),
            _match(match_id="missing-goals", home_goals=None),
            _match(match_id="duplicate"),
            _match(match_id="duplicate"),
        ]
    )
    kept, audit = select_refit_rows(frame)
    assert list(kept["match_id"]) == ["earlier", "later"]
    assert audit["excluded_2026_2027"] == 1
    assert "2026/2027" not in set(kept["season_name"])
    assert audit["training_seasons"][-1] == "2025/2026"
    assert audit["excluded_duplicate"] == 2
    leaked = _frame([_match(prediction_cutoff=utc("2020-08-01T15:00:00Z"), kickoff_time=utc("2020-08-01T15:00:00Z"))])
    with pytest.raises(RuntimeError, match="cutoff"):
        select_refit_rows(leaked)


def test_frozen_hyperparameters_reject_a_new_search():
    parameters = frozen_xgboost_parameters(CONFIG)
    assert parameters["max_depth"] == 2
    assert parameters["n_estimators"] == 101
    assert parameters["min_child_weight"] == 40
    changed = json.loads(json.dumps(CONFIG))
    changed["xgboost_c"]["hyperparameters"]["max_depth"] = 6
    with pytest.raises(RuntimeError, match="frozen"):
        frozen_xgboost_parameters(changed)
    changed["xgboost_c"]["hyperparameters"]["max_depth"] = 2
    changed["xgboost_c"]["hyperparameters"]["n_estimators"] = 250
    with pytest.raises(RuntimeError, match="101"):
        frozen_xgboost_parameters(changed)


def test_elo_updates_only_from_earlier_results_and_initializes_unknown_teams():
    engine = EloEngine(initial_rating=1500, k_factor=20, home_advantage=100, offseason_regression=0)
    first = utc("2024-08-01T17:00:00Z")
    second = utc("2024-08-08T17:00:00Z")
    history = [
        EloMatch("m1", "s1", first, "promoted", "established", 2, 0),
    ]
    before = engine.ratings_as_of(history, [EloTarget("m1", "s1", first - timedelta(hours=1), "promoted", "established")])
    after = engine.ratings_as_of(history, [EloTarget("m2", "s1", second, "promoted", "returning")])
    assert before["m1"].home_elo == 1500
    assert before["m1"].away_elo == 1500
    assert after["m2"].home_elo != 1500
    assert after["m2"].away_elo == 1500
    same_instant = engine.ratings_as_of(
        [*history, EloMatch("m2", "s1", first, "other", "rest", 1, 1)],
        [EloTarget("m2", "s1", first, "other", "rest")],
    )
    assert same_instant["m2"].home_elo == 1500


def test_skip_categories_keep_the_original_reason_code():
    assert skip_category("beyond_horizon") == "too_early"
    assert skip_category("inside_minimum_lead") == "too_close_to_kickoff"
    assert skip_category("duplicate") == "already_predicted"
    assert skip_category("status_postponed") == "invalid_fixture_status"
    assert skip_category("outside_target_competitions") == "unsupported_competition"
    assert skip_category("kickoff_not_instant") == "missing_kickoff"
    assert skip_category("MISSING") == "missing_required_features"
    assert skip_category("STALE") == "stale_data"
    assert skip_category("model_artifact_unavailable") == "model_artifact_unavailable"
    assert category_counts([{"reason": "beyond_horizon"}], duplicates=1)["too_early"] == 1
    assert category_counts([{"reason": "beyond_horizon"}], duplicates=1)["already_predicted"] == 1


def test_upcoming_window_reschedule_and_recommendation():
    now = utc("2026-11-03T12:00:00Z")
    soon = utc("2026-11-04T18:00:00Z")
    later = utc("2026-11-10T18:00:00Z")
    report = build_upcoming_report(
        [
            {
                "match_id": "soon",
                "competition": "Ligue 1",
                "home_team": "Home",
                "away_team": "Away",
                "kickoff": soon,
                "status": "SCHEDULED",
                "kickoff_precision": "INSTANT",
                "target_league": True,
                "predictions": [
                    {
                        "policy_name": "manual-daily-v1",
                        "timing": "ON_TIME",
                        "record_status": "ACTIVE",
                        "scheduled_kickoff": soon - timedelta(days=1),
                        "model_name": "xgboost_c",
                        "model_version": "1.0.0",
                    }
                ],
            },
            {
                "match_id": "later",
                "competition": "Serie A",
                "home_team": "A",
                "away_team": "B",
                "kickoff": later,
                "status": "SCHEDULED",
                "kickoff_precision": "INSTANT",
                "target_league": True,
                "predictions": [],
            },
            {
                "match_id": "done",
                "competition": "Premier League",
                "home_team": "Old",
                "away_team": "Side",
                "kickoff": now - timedelta(days=1),
                "status": "FINISHED",
                "kickoff_precision": "INSTANT",
                "target_league": True,
                "predictions": [],
            },
            {
                "match_id": "postponed",
                "competition": "Bundesliga",
                "home_team": "Post",
                "away_team": "Poned",
                "kickoff": soon,
                "status": "POSTPONED",
                "kickoff_precision": "INSTANT",
                "target_league": True,
                "predictions": [],
            },
        ],
        now=now,
    )
    soon_row = report["fixtures"][0]
    assert soon_row["match_id"] == "soon"
    assert soon_row["eligibility"] == "eligible"
    assert soon_row["rescheduled"] is True
    assert soon_row["prediction_exists"] is False
    assert report["fixtures"][1]["eligibility"] == "too_early"
    assert report["excluded_counts"]["finished"] == 1
    assert report["postponed_or_rescheduled"][0]["eligibility_reason"] == "postponed"
    assert report["recommendation"]["action"] == "run_now"
    assert report["scheduled_automatically"] is False
    waiting = build_upcoming_report(
        [
            {
                "match_id": "later",
                "competition": "La Liga",
                "home_team": "A",
                "away_team": "B",
                "kickoff": later,
                "status": "SCHEDULED",
                "kickoff_precision": "INSTANT",
                "target_league": True,
                "predictions": [],
            }
        ],
        now=now,
    )
    assert waiting["recommendation"]["action"] == "wait_for_window"
    assert "pnpm daily" in waiting["recommendation"]["message"]


def test_coupe_de_france_stays_unavailable_without_a_provider_call():
    manifest = {
        "competitions": [
            {
                "name": "Coupe de France",
                "internalName": "Coupe de France",
                "availability": "MATCHED",
                "competitionExternalId": "france-cup",
                "seasons": [
                    {
                        "name": "2026/2027",
                        "availability": "UNAVAILABLE",
                        "providerSeasonId": None,
                        "reason": "The provider response did not include this season id.",
                    }
                ],
            }
        ]
    }
    report = investigate_coupe_de_france(
        catalog={"competitions": [{"internalName": "Coupe de France", "predictionTarget": False, "historicalContext": True}]},
        cup_manifest=manifest,
        season="2026/2027",
        selected_in_current_config=True,
    )
    assert report["availability"] == "UNAVAILABLE"
    assert report["provider_season_id"] is None
    assert report["provider_called"] is False
    assert report["added_to_synchronization"] is False
    assert "invented" not in report["reason"].lower()


def test_shadow_comparison_requires_the_same_snapshot_and_policy():
    created = utc("2026-11-03T12:00:00Z")
    kickoff = utc("2026-11-04T18:00:00Z")

    def row(model: str, version: str, **overrides: object) -> dict[str, object]:
        body: dict[str, object] = {
            "match_id": "m",
            "origin": "PROSPECTIVE",
            "policy_name": "manual-daily-v1",
            "timing": "ON_TIME",
            "record_status": "ACTIVE",
            "model_name": model,
            "model_version": version,
            "home_win": 0.5,
            "draw": 0.3,
            "away_win": 0.2,
            "created_at": created,
            "actual_lead_hours": 30,
            "competition_name": "Premier League",
            "feature_snapshot_fingerprint": "same",
        }
        body.update(overrides)
        return body

    matches = [{"match_id": "m", "status": "FINISHED", "home_goals": 1, "away_goals": 0, "score_semantics": "REGULATION"}]
    report = build_shadow_comparison(
        [
            row("xgboost_c", "1.0.0"),
            row("xgboost_c", "1.1.0"),
            row("elo", "1.0.0"),
            row("elo", "1.1.0"),
            row("xgboost_c", "1.0.0", match_id="other", policy_name="lead-24h"),
        ],
        matches,
        policy_name="manual-daily-v1",
    )
    pair = report["pairs"][0]
    assert pair["completed_matches"] == 1
    assert pair["log_loss"]["left"] is not None
    assert pair["superiority_established"] is False
    assert report["superiority_established"] is False
    assert report["automatic_promotion"] is False
    different = build_shadow_comparison(
        [row("xgboost_c", "1.0.0"), row("xgboost_c", "1.1.0", feature_snapshot_fingerprint="other")],
        matches,
        policy_name="manual-daily-v1",
    )
    assert different["pairs"][0]["completed_matches"] == 0
    assert different["pairs"][0]["limited_comparisons"] == 1
    empty = build_shadow_comparison([], [], policy_name="manual-daily-v1")
    assert empty["pairs"][0]["log_loss"]["left"] is None
    assert empty["pairs"][0]["uncertainty"]["status"] == "unavailable"


def test_versions_stay_separate_and_promotion_is_explicit(tmp_path: Path):
    kickoff = utc("2026-11-05T12:00:00Z")
    existing = [ExistingPrediction("p1", "manual-daily-v1", kickoff, "ACTIVE")]
    assert plan_storage(existing, policy_name="manual-daily-v1", scheduled_kickoff=kickoff).action == "duplicate"
    roles = default_roles()
    assert roles["primary"] == {"xgboost_c": "1.0.0", "elo": "1.0.0"}
    assert roles["shadow_enabled"] is False
    assert roles["automatic_promotion"] is False
    path = tmp_path / "model-roles.json"
    with pytest.raises(RuntimeError, match="confirmation"):
        promote_model(path, model_name="xgboost_c", version="1.1.0", confirm=False)
    assert not path.exists()
    promoted = promote_model(path, model_name="xgboost_c", version="1.1.0", confirm=True)
    assert promoted["primary"]["xgboost_c"] == "1.1.0"
    assert promoted["primary"]["elo"] == "1.0.0"
    restored = rollback_models(path, confirm=True)
    assert restored["primary"] == {"xgboost_c": "1.0.0", "elo": "1.0.0"}
    with pytest.raises(RuntimeError, match="confirmation"):
        rollback_models(path, confirm=False)


def test_daily_still_accepts_zero_predictions_and_records_the_category(tmp_path: Path):
    def command(payload: dict[str, object] | None = None) -> CommandOutput:
        return CommandOutput(0, payload or {"competitions": [], "estimatedRequests": 0})

    def health() -> CommandOutput:
        return CommandOutput(
            0,
            {
                "leagues": [
                    {
                        "competition": name,
                        "fixtures": 1,
                        "byStatus": {"FINISHED": 0},
                        "latestFetchedAt": "2026-11-03T11:00:00+00:00",
                        "synchronization": {
                            "lastSuccessfulCompleteSyncAt": "2026-11-03T11:00:00+00:00",
                            "lastSuccessfulValidatedFetchAt": "2026-11-03T11:00:00+00:00",
                            "lastChangedDataAt": "2026-11-02T22:54:00+00:00",
                            "completionState": "COMPLETED",
                            "requestCount": 1,
                        },
                    }
                    for name in ("Premier League", "La Liga", "Serie A", "Bundesliga", "Ligue 1")
                ]
            },
        )

    result = run_manual_daily(
        config={
            "deployment_version": "1.0.0",
            "season": "2026/2027",
            "scheduler_enabled": False,
            "manual_daily": {
                "policy_name": "manual-daily-v1",
                "min_lead_hours": 6,
                "max_lead_hours": 48,
                "target_competitions": ["Premier League", "La Liga", "Serie A", "Bundesliga", "Ligue 1"],
                "stale_fetch_hours": 48,
                "model_versions": {"xgboost_c": "1.0.0", "elo": "1.0.0"},
                "logging": {"format": "json", "redact_credentials": True},
                "duplicate_prevention": {"overwrite_probabilities": False},
            },
        },
        current_season={"provider": "footystats", "season": "2026/2027"},
        execute=True,
        env={"DATABASE_URL": "postgresql://local/test", "FOOTYSTATS_API_KEY": "real-key-value"},
        now=utc("2026-11-03T12:00:00Z"),
        dependencies=DailyDependencies(
            plan=lambda: command({"season": "2026/2027", "estimatedRequests": 1, "competitions": []}),
            sync=lambda: command({"reports": [{"results": [{"competitionName": "Premier League", "status": "COMPLETED", "providerRequests": 0, "fixturesInserted": 0, "fixturesUpdated": 0, "finishedMatchesInPayload": 0}]}]}),
            health=health,
            predict=lambda execute: {"stored": 0, "duplicates": 0, "skipped": [{"reason": "beyond_horizon"}], "failures": [], "dry_run_rows": [], "policy_name": "manual-daily-v1"},
            evaluate=lambda execute: {"policy_name": "manual-daily-v1", "completed_comparison_matches": 0, "comparison_on_identical_fixtures": {}},
            monitor=lambda execute: {"written": False},
        ),
        lock_path=tmp_path / ".daily.lock",
        workflow_lock_path=tmp_path / ".workflow.lock",
        artifacts_missing=[],
    )
    assert result.exit_code == 0
    assert result.summary["skipped_prediction_reasons"]["beyond_horizon"] == 1
    assert result.summary["skipped_prediction_categories"]["too_early"] == 1
    assert result.summary["shadow_inference"] is False
    assert result.summary["automatic_promotion"] is False
    assert result.summary["provider_called"] is True


def test_saved_shadow_artifacts_do_not_replace_version_1_0_0():
    root = ROOT / "services" / "ml" / "artifacts" / "prospective"
    candidate = root / "xgboost_c" / "1.1.0" / "metadata.json"
    if not candidate.is_file():
        pytest.skip("XGBoost 1.1.0 has not been trained in this checkout.")
    metadata = json.loads(candidate.read_text(encoding="utf-8"))
    elo = json.loads((root / "elo" / "1.1.0" / "model.json").read_text(encoding="utf-8"))
    deployment = json.loads((root / "deployment.json").read_text(encoding="utf-8"))
    assert metadata["model_version"] == "1.1.0"
    assert metadata["training_period"][0] == "2016/2017"
    assert metadata["training_period"][-1] == "2025/2026"
    assert "2026/2027" not in metadata["training_period"]
    assert metadata["hyperparameters"]["n_estimators"] == 101
    assert metadata["hyperparameters"]["max_depth"] == 2
    assert metadata["early_stopping"] is False
    assert metadata["class_order"] == ["H", "D", "A"]
    assert elo["model_version"] == "1.1.0"
    assert deployment["deployment_version"] == "1.0.0"
    assert deployment["models"]["xgboost_c"]["version"] == "1.0.0"
    assert (root / "xgboost_c" / "1.0.0" / "model.json").is_file()
    assert (root / "elo" / "1.0.0" / "model.json").is_file()


def test_shadow_mode_stays_disabled_in_configuration():
    assert CONFIG["shadow"]["enabled"] is False
    assert CONFIG["deployment_version"] == "1.0.0"
    assert CONFIG["manual_daily"]["model_versions"] == {"xgboost_c": "1.0.0", "elo": "1.0.0"}
    assert CONFIG["scheduler_enabled"] is False
