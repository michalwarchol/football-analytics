"""Phase 5.1 prospective operations. These tests do not call FootyStats."""

from __future__ import annotations

import multiprocessing
from datetime import timedelta
from pathlib import Path

import pandas as pd
import pytest

from football_analytics_ml.evaluation.metrics import accuracy, multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.base import MatchPrediction, validate_outcome_probabilities
from football_analytics_ml.prospective.audit import build_match_audit
from football_analytics_ml.prospective.distribution import compare_to_reference, reference_from_frame
from football_analytics_ml.prospective.evaluate import aggregate_from_per_match, build_evaluation_report
from football_analytics_ml.prospective.freshness import assess_freshness
from football_analytics_ml.prospective.ledger import ExistingPrediction, plan_storage
from football_analytics_ml.prospective.opportunities import classify_opportunity
from football_analytics_ml.prospective.operations import (
    append_failure,
    build_workflow_plan,
    read_failures,
    scan_fixtures,
    sync_is_recent,
    workflow_lock,
)
from football_analytics_ml.prospective.per_match import outcome_label, score_prediction
from football_analytics_ml.prospective.refit import PROTECTED_VERSION, assert_shadow_label, build_refit_plan
from football_analytics_ml.prospective.timing import authentic_created_at, classify_prediction_time
from synthetic import utc

RECORDED = [
    ("9aea39ab-0c2e-4027-a138-39264501f88d", "Serie A", "Sassuolo", "Fiorentina", 2, 4, 0.34588165, 0.28788103, 0.36623732, 0.36317698, 0.28108190, 0.35574112),
    ("1910944e-c3c2-4d14-9706-0851c5cf02a2", "Serie A", "Atalanta", "Parma", 0, 3, 0.66337958, 0.18287561, 0.15374481, 0.64106823, 0.22895913, 0.12997264),
    ("fa6162b6-64a9-4402-b3b1-9bf682ec43e0", "Ligue 1", "Lorient", "Brest", 0, 2, 0.41664814, 0.30419374, 0.27915812, 0.43786649, 0.27402158, 0.28811193),
    ("fae3b6e4-8b9d-4a6c-b118-3850d16802d8", "La Liga", "Deportivo La Coruña", "CA Osasuna", 2, 1, 0.38828739, 0.26937303, 0.34233958, 0.34443739, 0.29611223, 0.35945038),
    ("2acc87de-7f32-4091-8c05-75b594e3166e", "Premier League", "Newcastle United", "Everton", 0, 1, 0.47398784, 0.26081069, 0.26520147, 0.48169500, 0.24588774, 0.27241726),
]


def _rows():
    predictions = []
    matches = []
    created = utc("2026-11-01T17:10:15Z")
    for match_id, league, home, away, home_goals, away_goals, xh, xd, xa, eh, ed, ea in RECORDED:
        kickoff = utc("2026-11-02T17:30:00Z")
        matches.append(
            {
                "match_id": match_id,
                "status": "FINISHED",
                "home_goals": home_goals,
                "away_goals": away_goals,
                "score_semantics": "REGULATION",
                "kickoff_time": kickoff,
                "home_team": home,
                "away_team": away,
                "competition_name": league,
            }
        )
        for model, probabilities in (("xgboost_c", (xh, xd, xa)), ("elo", (eh, ed, ea))):
            predictions.append(
                {
                    "match_id": match_id,
                    "origin": "PROSPECTIVE",
                    "policy_name": "lead-24h",
                    "timing": "ON_TIME",
                    "record_status": "ACTIVE",
                    "model_name": model,
                    "model_version": "1.0.0",
                    "home_win": probabilities[0],
                    "draw": probabilities[1],
                    "away_win": probabilities[2],
                    "created_at": created,
                    "freshness_status": "UNVERIFIED",
                    "competition_name": league,
                    "home_team": home,
                    "away_team": away,
                    "scheduled_kickoff": kickoff,
                    "actual_lead_hours": 24.3,
                }
            )
    return predictions, matches


def test_recorded_labels_follow_home_and_away_goals():
    assert outcome_label(2, 4) == "A"
    assert outcome_label(2, 1) == "H"
    assert outcome_label(1, 1) == "D"
    predictions, matches = _rows()
    audit = build_match_audit(predictions, matches, generated_at=utc("2026-11-03T00:00:00Z"))
    assert audit["issues"] == []
    assert audit["outcome_distribution"] == {"H": 1, "D": 0, "A": 4}
    assert audit["elo_accuracy"]["genuine"] is True
    assert audit["elo_accuracy"]["home_away_swap_rejected"] is True
    assert audit["predictions_modified"] is False


def test_per_match_mean_reproduces_the_recorded_aggregate():
    predictions, matches = _rows()
    report = build_evaluation_report(predictions, matches, policy_name="lead-24h")
    detail = aggregate_from_per_match(report["per_match"])
    for name, expected_loss, expected_brier, expected_accuracy in (
        ("xgboost_c", 1.2852373568160425, 0.7952274326030008, 0.4),
        ("elo", 1.3369305670232863, 0.8176857597085061, 0.0),
    ):
        assert report["per_model"][name]["matches"] == 5
        assert detail[name]["log_loss"] == pytest.approx(report["per_model"][name]["log_loss"])
        assert detail[name]["brier_score"] == pytest.approx(report["per_model"][name]["brier_score"])
        assert detail[name]["accuracy"] == pytest.approx(report["per_model"][name]["accuracy"])
        assert report["per_model"][name]["log_loss"] == pytest.approx(expected_loss, rel=1e-12, abs=1e-12)
        assert report["per_model"][name]["brier_score"] == pytest.approx(expected_brier, rel=1e-12, abs=1e-12)
        assert report["per_model"][name]["accuracy"] == pytest.approx(expected_accuracy)
    scored = []
    labels = []
    for row in report["per_match"]:
        body = row["models"]["elo"]
        probabilities = body["probabilities"]
        scored.append(
            MatchPrediction(
                match_id=row["match_id"],
                model="elo",
                model_version="1.0.0",
                probabilities=validate_outcome_probabilities(probabilities["H"], probabilities["D"], probabilities["A"]),
            )
        )
        labels.append(row["actual_outcome"])
    series = pd.Series(labels)
    assert multiclass_log_loss(scored, series)["log_loss"] == pytest.approx(detail["elo"]["log_loss"])
    assert multiclass_brier_score(scored, series) == pytest.approx(detail["elo"]["brier_score"])
    assert accuracy(scored, series) == 0.0
    assert all(row["models"]["elo"]["correct"] is False for row in report["per_match"])
    assert sum(row["models"]["xgboost_c"]["correct"] for row in report["per_match"]) == 2


def test_late_policy_is_not_mixed_into_the_lead_24h_comparison():
    predictions, matches = _rows()
    predictions.append({**predictions[0], "policy_name": "lead-24h-late", "timing": "LATE", "match_id": "other"})
    matches.append({**matches[0], "match_id": "other"})
    report = build_evaluation_report(predictions, matches, policy_name="lead-24h")
    assert report["completed_comparison_matches"] == 5


def test_freshness_keeps_historical_uncertainty_separate_from_a_recent_fetch():
    created = utc("2026-11-01T17:10:15Z")
    decision = assess_freshness(
        kickoff_precision="INSTANT",
        unverified_history=True,
        unknown_publication=True,
        missing_history=False,
        schema_error=None,
        latest_target_fetch=created - timedelta(hours=2),
        created_at=created,
        stale_fetch_hours=48,
        block_on_unverified_history=False,
        latest_recent_result_fetch=created - timedelta(hours=2),
        null_feature_count=2,
    )
    assert decision.status == "UNVERIFIED"
    assert decision.historical_provenance == "UNVERIFIED"
    assert decision.current_fixture_freshness == "FRESH"
    assert decision.recent_result_freshness == "FRESH"
    assert decision.feature_coverage == "PARTIAL"
    assert decision.prediction_readiness == "DEGRADED"
    assert decision.blocked is False


def test_stale_and_post_cutoff_observations_can_block():
    created = utc("2026-11-01T17:10:15Z")
    stale = assess_freshness(
        kickoff_precision="INSTANT",
        unverified_history=False,
        unknown_publication=False,
        missing_history=False,
        schema_error=None,
        latest_target_fetch=created - timedelta(hours=72),
        created_at=created,
        stale_fetch_hours=48,
        block_on_unverified_history=False,
    )
    assert stale.status == "STALE"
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
    assert blocked.status == "BLOCKED"
    assert blocked.blocked is True


def test_feature_reference_excludes_later_seasons_and_small_samples_skip_psi():
    frame = pd.DataFrame(
        {
            "season_name": ["2016/2017"] * 40 + ["2022/2023"] * 40 + ["2024/2025"] * 10 + ["2026/2027"] * 5,
            "home_elo": list(range(80)) + [10_000] * 15,
            "away_elo": [1500.0] * 95,
        }
    )
    reference = reference_from_frame(
        frame,
        seasons=["2016/2017", "2022/2023"],
        features=["home_elo", "away_elo"],
        model_name="xgboost_c",
        model_version="1.0.0",
        dataset_fingerprint="abc",
    )
    assert reference["reference_rows"] == 80
    assert "2024/2025" in reference["excluded_seasons_present_in_source"]
    assert "2026/2027" in reference["excluded_seasons_present_in_source"]
    comparison = compare_to_reference(reference, [{"home_elo": 1600.0, "away_elo": None}, {"home_elo": 1610.0, "away_elo": 1500.0}], min_current_rows=30)
    assert comparison["insufficient_sample"] is True
    assert comparison["features"][0]["psi"] is None
    assert comparison["automatic_rejection"] is False
    with pytest.raises(ValueError, match="outside the deployed training block"):
        reference_from_frame(frame, seasons=["2024/2025"], features=["home_elo"], model_name="xgboost_c", model_version="1.0.0", dataset_fingerprint=None)


def test_prediction_window_is_missed_instead_of_backdated():
    kickoff = utc("2026-11-02T17:30:00Z")
    created = utc("2026-11-01T17:10:15Z")
    on_time = classify_prediction_time(
        kickoff=kickoff,
        created_at=created,
        lead_hours=24,
        early_window_hours=3,
        allow_early=False,
        allow_late=False,
    )
    assert on_time.timing == "ON_TIME"
    missed_clock = kickoff - timedelta(hours=20)
    missed = classify_prediction_time(
        kickoff=kickoff,
        created_at=missed_clock,
        lead_hours=24,
        early_window_hours=3,
        allow_early=False,
        allow_late=False,
    )
    assert missed.action == "skip"
    assert missed.reason == "after_cutoff"
    with pytest.raises(ValueError, match="backdate"):
        authentic_created_at(kickoff - timedelta(hours=25), missed_clock)
    state = classify_opportunity(
        kickoff=kickoff,
        now=missed_clock,
        first_observed_at=utc("2026-11-01T12:00:00Z"),
        predictions=[],
        status="SCHEDULED",
    )
    assert state == "MISSED"
    late_discovery = classify_opportunity(
        kickoff=kickoff,
        now=missed_clock,
        first_observed_at=missed_clock,
        predictions=[],
        status="SCHEDULED",
    )
    assert late_discovery == "DISCOVERED_LATE"
    covered = classify_opportunity(
        kickoff=kickoff,
        now=missed_clock,
        first_observed_at=utc("2026-11-01T12:00:00Z"),
        predictions=[{"policy_name": "lead-24h", "timing": "ON_TIME", "scheduled_kickoff": kickoff}],
        status="FINISHED",
    )
    assert covered == "COVERED"


def test_duplicate_plan_and_scheduler_scan_are_idempotent():
    kickoff = utc("2026-11-02T17:30:00Z")
    existing = [ExistingPrediction("p1", "lead-24h", kickoff, "ACTIVE")]
    assert plan_storage(existing, policy_name="lead-24h", scheduled_kickoff=kickoff).action == "duplicate"
    scan = scan_fixtures(
        [
            {
                "match_id": "m",
                "match_name": "A vs B",
                "kickoff": kickoff,
                "status": "SCHEDULED",
                "first_observed_at": utc("2026-11-01T12:00:00Z"),
                "predictions": [{"policy_name": "lead-24h", "timing": "ON_TIME", "scheduled_kickoff": kickoff}],
            }
        ],
        now=utc("2026-11-01T17:10:15Z"),
    )
    assert scan["counts"]["COVERED"] == 1
    assert scan["rewritten_timestamps"] is False


def test_workflow_dry_run_does_not_call_the_provider_and_blocks_a_stale_execute(tmp_path: Path):
    now = utc("2026-11-03T00:00:00Z")
    plan = build_workflow_plan(
        config={"stale_fetch_hours": 48, "scheduler_enabled": False},
        now=now,
        latest_fetch=now - timedelta(hours=80),
        fixture_scan={"counts": {"MISSED": 1}, "attention": []},
        execute=True,
        include_sync=False,
    )
    assert plan["provider_called"] is False
    assert plan["mode"] == "execute"
    assert "current_season_fetch_is_older_than_the_stale_window" in plan["blocked_reasons"]
    assert sync_is_recent(now - timedelta(hours=1), now, max_age_hours=48) is True
    append_failure(tmp_path, {"kind": "sync_failure", "status": 429})
    assert read_failures(tmp_path)[0]["status"] == 429


def _hold_lock(path: str, ready: multiprocessing.synchronize.Event, release: multiprocessing.synchronize.Event) -> None:
    with workflow_lock(Path(path)) as acquired:
        ready.set()
        assert acquired is True
        release.wait(5)


def test_workflow_lock_prevents_overlap(tmp_path: Path):
    path = tmp_path / ".workflow.lock"
    ready = multiprocessing.Event()
    release = multiprocessing.Event()
    process = multiprocessing.Process(target=_hold_lock, args=(str(path), ready, release))
    process.start()
    assert ready.wait(5)
    with workflow_lock(path) as acquired:
        assert acquired is False
    release.set()
    process.join(5)
    assert process.exitcode == 0


def test_refit_plan_keeps_version_1_and_rejects_a_shadow_backdate(tmp_path: Path):
    deployment = tmp_path / "prospective"
    for name in ("xgboost_c", "elo"):
        directory = deployment / name / PROTECTED_VERSION
        directory.mkdir(parents=True)
        (directory / "model.json").write_text("{}", encoding="utf-8")
    (deployment / "deployment.json").write_text('{"deployment_version": "1.0.0", "models": {}}', encoding="utf-8")
    config = {
        "deployment_version": "1.0.0",
        "refit_version": "1.1.0",
        "xgboost_c": {"hyperparameters": {"max_depth": 2}},
        "elo": {"hyperparameters": {"elo_k_factor": 20}},
    }
    plan = build_refit_plan(config, deployment_dir=deployment, now=utc("2026-11-03T00:00:00Z"))
    assert plan["executed"] is False
    assert plan["deployed"] is False
    assert plan["protected_version"] == "1.0.0"
    assert "2024/2025" in plan["do_not_tune_on"]
    assert "2026/2027" not in plan["training_seasons"]
    config["refit_version"] = "1.0.0"
    with pytest.raises(RuntimeError, match="1.0.0"):
        build_refit_plan(config, deployment_dir=deployment)
    now = utc("2026-11-03T00:00:00Z")
    assert_shadow_label("PROSPECTIVE", "1.1.0", now, now)
    with pytest.raises(RuntimeError, match="backdated"):
        assert_shadow_label("PROSPECTIVE", "1.1.0", now - timedelta(hours=1), now)


def test_one_score_uses_class_order_home_draw_away():
    scored = score_prediction(0.2, 0.3, 0.5, "A")
    assert scored["argmax"] == "A"
    assert scored["correct"] is True
    home = score_prediction(0.66337958, 0.18287561, 0.15374481, "A")
    assert home["argmax"] == "H"
    assert home["correct"] is False
