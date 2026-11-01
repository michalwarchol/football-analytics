"""Prospective timing, feature parity, and evaluation alignment."""

from __future__ import annotations

import json
from datetime import timedelta
from pathlib import Path

import pandas as pd
import pytest

from football_analytics_ml.advanced.artifacts import load_fitted_model
from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.dataset.variants import CrossCompetitionConfig, build_dataset_variants, build_inference_variants
from football_analytics_ml.features.cross_registry import VARIANT_C_FEATURES
from football_analytics_ml.features.registry import FEATURE_NAMES
from football_analytics_ml.prospective import JUSTIFIED_FEATURE_DIFFERENCES, PARITY_VERSION
from football_analytics_ml.prospective.deploy import freeze_deployment
from football_analytics_ml.prospective.evaluate import build_evaluation_report
from football_analytics_ml.prospective.freshness import assess_freshness
from football_analytics_ml.prospective.ledger import (
    ExistingPrediction,
    LedgerError,
    aligned_model_sample,
    classify_match_outcome,
    normalize_probabilities,
    plan_storage,
)
from football_analytics_ml.prospective.observations import filter_sources_for_cutoff, result_observation_index
from football_analytics_ml.prospective.schema import FeatureSchemaError, require_feature_columns
from football_analytics_ml.prospective.timing import authentic_created_at, classify_prediction_time
from synthetic import make_match, utc


def _finished(match_id: str, kickoff: str, home: str, away: str, home_goals: int, away_goals: int):
    match = make_match(
        match_id,
        kickoff,
        home,
        away,
        home_goals,
        away_goals,
        competition_id="premier-league",
        competition_name="Premier League",
        season_name="2018/2019",
    )
    return type(match)(**{**match.__dict__, "competition_category": "DOMESTIC_LEAGUE", "score_semantics": "REGULATION"})


def _scheduled_copy(match):
    return type(match)(**{**match.__dict__, "status": "SCHEDULED", "home_goals": None, "away_goals": None})


def test_inference_matches_historical_features_for_the_same_cutoff():
    matches = [
        _finished("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 2, 0),
        _finished("m2", "2018-08-11T15:00:00Z", "Arsenal", "Chelsea", 1, 1),
        _finished("m3", "2018-08-20T15:00:00Z", "Everton", "Chelsea", 0, 1),
    ]
    config = CrossCompetitionConfig(target_competition_ids=frozenset({"premier-league"}))
    historical = build_dataset_variants(matches, config=config, generated_at=utc("2026-01-01T00:00:00Z"))
    prospective_matches = [_scheduled_copy(matches[2]), matches[0], matches[1]]
    inference = build_inference_variants(
        prospective_matches,
        config=config,
        target_ids={"m3"},
        generated_at=utc("2026-01-01T00:00:00Z"),
    )
    columns = [name for name in (*FEATURE_NAMES, *VARIANT_C_FEATURES) if name in historical.full_context.columns]
    left = historical.full_context.loc[historical.full_context["match_id"] == "m3", columns].iloc[0]
    right = inference.full_context.loc[inference.full_context["match_id"] == "m3", columns].iloc[0]
    for name in columns:
        assert _same(left[name], right[name]), name
    assert list(JUSTIFIED_FEATURE_DIFFERENCES) == []
    assert PARITY_VERSION == "1.0.0"
    assert pd.isna(inference.full_context.iloc[0]["home_goals"])


def test_missing_feature_stays_null():
    matches = [_finished("only", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0)]
    config = CrossCompetitionConfig(target_competition_ids=frozenset({"premier-league"}))
    inference = build_inference_variants(matches, config=config, target_ids={"only"})
    assert pd.isna(inference.full_context.iloc[0]["home_avg_shots_last_5"])


def test_result_observed_after_cutoff_is_excluded():
    early = _finished("early", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 3, 0)
    late = _finished("late", "2018-08-10T15:00:00Z", "Arsenal", "Chelsea", 0, 2)
    target = _finished("target", "2018-08-20T15:00:00Z", "Everton", "Chelsea", 1, 0)
    cutoff = target.kickoff_time - timedelta(hours=24)
    kept, unverified, excluded = filter_sources_for_cutoff(
        [early, late, target],
        {"early": early.kickoff_time, "late": cutoff + timedelta(hours=1)},
        target_id="target",
        cutoff=cutoff,
    )
    assert {match.match_id for match in kept} == {"early", "target"}
    assert excluded == ["late"]
    assert unverified == []
    config = CrossCompetitionConfig(target_competition_ids=frozenset({"premier-league"}))
    without_late = build_inference_variants(kept, config=config, target_ids={"target"})
    with_late = build_inference_variants([early, late, target], config=config, target_ids={"target"})
    assert _same(without_late.full_context.iloc[0]["away_avg_goals_scored_last_5"], with_late.full_context.iloc[0]["away_avg_goals_scored_last_5"]) is False


def test_unknown_publication_is_not_backdated():
    observed = result_observation_index(
        [
            {
                "match_id": "m",
                "status": "FINISHED",
                "home_goals": 1,
                "away_goals": 0,
                "first_observed_at": utc("2018-08-01T20:00:00Z"),
                "published_at": None,
                "fetched_at": utc("2018-08-01T20:00:00Z"),
            }
        ]
    )
    assert observed["m"] == utc("2018-08-01T20:00:00Z")
    decision = assess_freshness(
        kickoff_precision="INSTANT",
        unverified_history=False,
        unknown_publication=True,
        missing_history=False,
        schema_error=None,
        latest_target_fetch=utc("2018-08-01T20:00:00Z"),
        created_at=utc("2018-08-02T12:00:00Z"),
        stale_fetch_hours=48,
        block_on_unverified_history=False,
    )
    assert decision.status == "UNVERIFIED"
    assert decision.blocked is False


def test_timing_does_not_backdate_or_relabel_late_rows():
    kickoff = utc("2026-12-01T15:00:00Z")
    on_time = classify_prediction_time(
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=25),
        lead_hours=24,
        early_window_hours=3,
        allow_early=False,
        allow_late=False,
    )
    assert on_time.action == "store"
    assert on_time.timing == "ON_TIME"
    assert on_time.policy_name == "lead-24h"
    late = classify_prediction_time(
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=6),
        lead_hours=24,
        early_window_hours=3,
        allow_early=False,
        allow_late=True,
    )
    assert late.timing == "LATE"
    assert late.policy_name == "lead-24h-late"
    assert late.cutoff == kickoff - timedelta(hours=6)
    refused = classify_prediction_time(
        kickoff=kickoff,
        created_at=kickoff - timedelta(hours=6),
        lead_hours=24,
        early_window_hours=3,
        allow_early=False,
        allow_late=False,
    )
    assert refused.action == "skip"
    with pytest.raises(ValueError, match="backdate"):
        authentic_created_at(utc("2026-01-01T00:00:00Z"), utc("2026-11-01T12:00:00Z"))


def test_probabilities_sum_to_one_and_missing_columns_are_rejected():
    home, draw, away = normalize_probabilities(0.5, 0.3, 0.2)
    assert abs(float(home) + float(draw) + float(away) - 1) < 1e-9
    frame = pd.DataFrame([{"home_elo": 1500.0}])
    with pytest.raises(FeatureSchemaError):
        require_feature_columns(frame, ["home_elo", "away_elo"])


def test_prediction_plan_is_immutable_and_supersedes_a_new_kickoff():
    kickoff = utc("2026-12-01T15:00:00Z")
    existing = [
        ExistingPrediction("p1", "lead-24h", kickoff, "ACTIVE"),
    ]
    assert plan_storage(existing, policy_name="lead-24h", scheduled_kickoff=kickoff).action == "duplicate"
    moved = plan_storage(existing, policy_name="lead-24h", scheduled_kickoff=kickoff + timedelta(days=1))
    assert moved.action == "insert"
    assert moved.supersede_ids == ("p1",)


def test_cancelled_and_unfinished_scores_are_excluded():
    assert classify_match_outcome({"status": "CANCELLED", "home_goals": 0, "away_goals": 0})["eligible"] is False
    assert classify_match_outcome({"status": "SCHEDULED", "home_goals": 0, "away_goals": 0})["exclusion_reason"] == "not_finished"
    finished = classify_match_outcome({"status": "FINISHED", "home_goals": 0, "away_goals": 0, "score_semantics": "REGULATION"})
    assert finished["eligible"] is True
    assert finished["result"] == "D"


def test_evaluation_keeps_models_on_the_same_fixtures_and_rejects_retrospective_rows():
    rows = [
        _prediction("m1", "xgboost_c"),
        _prediction("m1", "elo"),
        _prediction("m2", "xgboost_c", policy="lead-6h"),
    ]
    outcomes = {
        "m1": {"eligible": True, "result": "H", "exclusion_reason": None},
        "m2": {"eligible": True, "result": "A", "exclusion_reason": None},
    }
    sample = aligned_model_sample(rows, outcomes, policy_name="lead-24h")
    assert sample["comparison_matches"] == 1
    assert sample["sample_establishes_superiority"] is False
    report = build_evaluation_report(
        rows,
        [
            {"match_id": "m1", "status": "FINISHED", "home_goals": 1, "away_goals": 0, "score_semantics": "REGULATION"},
            {"match_id": "m2", "status": "FINISHED", "home_goals": 0, "away_goals": 1, "score_semantics": "REGULATION"},
        ],
        policy_name="lead-24h",
    )
    assert report["kind"] == "prospective"
    assert report["separate_from_retrospective"] is True
    assert report["superiority"]["established"] is False
    with pytest.raises(LedgerError):
        aligned_model_sample([{**rows[0], "origin": "RETROSPECTIVE"}], outcomes, policy_name="lead-24h")


def test_saved_xgboost_columns_belong_to_the_registries():
    directory = ROOT / "services" / "ml" / "artifacts" / "advanced-ml" / "models" / "xgboost_C"
    if not (directory / "model.json").is_file():
        pytest.skip("XGBoost C artifact is not present")
    model, metadata = load_fitted_model(directory)
    allowed = set(FEATURE_NAMES) | set(VARIANT_C_FEATURES)
    for name in [*model.preprocessor.numeric_features_, *model.preprocessor.categorical_features_]:
        assert name in allowed
    assert metadata["training_period"] == [
        "2016/2017",
        "2017/2018",
        "2018/2019",
        "2019/2020",
        "2020/2021",
        "2021/2022",
        "2022/2023",
    ]
    assert "2024/2025" not in metadata["training_period"]


def test_freeze_is_idempotent_and_refuses_a_changed_fingerprint(tmp_path: Path):
    source = ROOT / "services" / "ml" / "artifacts" / "advanced-ml" / "models" / "xgboost_C" / "model.json"
    elo = ROOT / "services" / "ml" / "artifacts" / "models" / "elo_baseline" / "model.json"
    if not source.is_file() or not elo.is_file():
        pytest.skip("trained artifacts are not present")
    config = json.loads((ROOT / "config" / "prospective.json").read_text(encoding="utf-8"))
    destination = tmp_path / "prospective"
    first = freeze_deployment(config, destination=destination)
    second = freeze_deployment(config, destination=destination)
    assert first["models"]["xgboost_c"]["artifact_fingerprint"] == second["models"]["xgboost_c"]["artifact_fingerprint"]
    assert first["retrained"] is False
    changed = json.loads((destination / "deployment.json").read_text(encoding="utf-8"))
    changed["models"]["xgboost_c"]["source_artifact_fingerprint"] = "different"
    (destination / "deployment.json").write_text(json.dumps(changed), encoding="utf-8")
    with pytest.raises(RuntimeError, match="different fingerprint"):
        freeze_deployment(config, destination=destination)


def _prediction(match_id: str, model: str, policy: str = "lead-24h") -> dict[str, object]:
    return {
        "match_id": match_id,
        "model_name": model,
        "model_version": "1.0.0",
        "origin": "PROSPECTIVE",
        "policy_name": policy,
        "timing": "ON_TIME",
        "record_status": "ACTIVE",
        "home_win": 0.5,
        "draw": 0.25,
        "away_win": 0.25,
        "actual_lead_hours": 24,
        "competition_name": "Premier League",
    }


def _same(left: object, right: object) -> bool:
    if pd.isna(left) and pd.isna(right):
        return True
    try:
        return abs(float(left) - float(right)) <= 1e-9
    except (TypeError, ValueError):
        return left == right
