"""Phase 4 boosting, preprocessing, and evaluation guards."""

from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytest

from football_analytics_ml.advanced.artifacts import assert_output_directory, load_fitted_model, predictions_match, save_fitted_model
from football_analytics_ml.advanced.boosting import fit_booster
from football_analytics_ml.advanced.config import AdvancedConfig, load_advanced_config
from football_analytics_ml.advanced.datasets import ablation_column_sets, assert_aligned, feature_columns_for_variant
from football_analytics_ml.advanced.ledger import ledger_rows, validate_ledger, validate_prospective_row
from football_analytics_ml.advanced.preprocessing import Preprocessor
from football_analytics_ml.advanced.probabilities import CLASS_ORDER, validate_probability_matrix
from football_analytics_ml.advanced.protocol import assert_development_seasons, protocol_frames, search_windows
from football_analytics_ml.advanced.scoring import per_class_log_loss, per_match_log_loss, score_frame
from football_analytics_ml.advanced.search import run_grid_search
from football_analytics_ml.cli.paths import ML_ROOT, ROOT
from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.evaluation.protocol import EXPOSED_EVALUATION_SEASONS, HISTORICAL_TRAINING_SEASONS
from football_analytics_ml.features.cross_registry import SCHEDULE_FEATURE_NAMES
from football_analytics_ml.features.registry import FEATURE_NAMES
from football_analytics_ml.models.base import InvalidPredictionError


def _params(algorithm: str, trees: int = 12) -> dict[str, float | int]:
    parameters: dict[str, float | int] = {
        "learning_rate": 0.4,
        "max_depth": 2,
        "subsample": 1.0,
        "colsample_bytree": 1.0,
        "reg_lambda": 1.0,
        "reg_alpha": 0.0,
        "n_estimators": trees,
    }
    if algorithm == "xgboost":
        parameters["min_child_weight"] = 0.0
    else:
        parameters["num_leaves"] = 4
        parameters["min_child_samples"] = 1
    return parameters


def _match_row(index: int, season: str, result: str, **features: object) -> dict[str, object]:
    start = datetime(2016, 8, 1, tzinfo=timezone.utc) + timedelta(days=index)
    goals = {"H": (1, 0), "D": (0, 0), "A": (0, 1)}[result]
    row: dict[str, object] = {
        "match_id": f"m{index}",
        "competition_id": "competition",
        "competition_name": "League",
        "season_id": season,
        "season_name": season,
        "home_team_id": "home",
        "away_team_id": "away",
        "kickoff_time": start,
        "prediction_cutoff": start - timedelta(hours=24),
        "home_goals": goals[0],
        "away_goals": goals[1],
        "match_result": result,
    }
    row.update(features)
    return row


def _separable_frame(rows_per_season: int = 15) -> pd.DataFrame:
    records = []
    index = 0
    for season_number, season in enumerate(HISTORICAL_TRAINING_SEASONS[:3]):
        for offset in range(rows_per_season):
            result = CLASS_ORDER[offset % 3]
            records.append(
                _match_row(
                    season_number * rows_per_season + offset,
                    season,
                    result,
                    signal=float(CLASS_ORDER.index(result)),
                    noise=0.1,
                    sometimes_missing=None if offset % 4 == 0 else float(offset),
                    constant_feature=1.0,
                    all_null=None,
                )
            )
            index += 1
    del index
    return pd.DataFrame(records)


@pytest.mark.parametrize("algorithm", ["xgboost", "lightgbm"])
def test_multiclass_probabilities_use_home_draw_away_order(algorithm: str) -> None:
    frame = _separable_frame()
    model = fit_booster(algorithm, frame, ["signal", "noise", "sometimes_missing", "constant_feature", "all_null"], _params(algorithm), seed=7, n_jobs=1, strict_registry=False)
    probabilities = model.predict_proba(frame)
    assert probabilities.shape == (len(frame), 3)
    assert list(CLASS_ORDER) == ["H", "D", "A"]
    assert np.all(probabilities.argmax(axis=1) == frame["match_result"].map({"H": 0, "D": 1, "A": 2}).to_numpy())
    totals = probabilities.sum(axis=1)
    assert np.all(np.isfinite(probabilities))
    assert np.all((probabilities >= 0) & (probabilities <= 1))
    assert np.allclose(totals, 1.0)


def test_invalid_probability_rows_are_rejected() -> None:
    with pytest.raises(InvalidPredictionError):
        validate_probability_matrix(np.asarray([[0.8, 0.2, 0.2]]))
    with pytest.raises(InvalidPredictionError):
        validate_probability_matrix(np.asarray([[np.nan, 0.0, 1.0]]))


def test_missing_values_stay_missing_and_are_not_zero() -> None:
    frame = _separable_frame()
    preprocessor = Preprocessor(strict_registry=False)
    preprocessor.fit(frame, ["signal", "noise", "sometimes_missing", "constant_feature", "all_null"])
    transformed = preprocessor.transform(frame)
    assert "constant_feature" not in transformed.columns
    assert "all_null" not in transformed.columns
    assert transformed["sometimes_missing"].isna().any()
    assert not transformed["sometimes_missing"].fillna(1).eq(0).all()
    assert "sometimes_missing__is_missing" in transformed.columns
    assert transformed.loc[transformed["sometimes_missing"].isna(), "sometimes_missing__is_missing"].eq(1).all()


def test_preprocessing_uses_training_rows_only() -> None:
    train = _separable_frame()
    train["stable"] = 3.0
    validation = train.copy()
    validation["stable"] = np.arange(len(validation), dtype=float)
    validation["signal"] = 1.0
    preprocessor = Preprocessor(strict_registry=False)
    preprocessor.fit(train, ["signal", "noise", "sometimes_missing", "stable"])
    assert "stable" in preprocessor.dropped_columns_
    transformed = preprocessor.transform(validation)
    assert "stable" not in transformed.columns
    assert transformed["signal"].nunique(dropna=False) == 1


def test_outcomes_and_future_scores_cannot_be_features() -> None:
    frame = _separable_frame()
    preprocessor = Preprocessor(strict_registry=False)
    with pytest.raises(ValueError, match="outcome"):
        preprocessor.fit(frame, ["signal", "match_result"])
    with pytest.raises(ValueError, match="outcome"):
        preprocessor.fit(frame, ["home_goals"])


def test_tree_inputs_are_not_scaled() -> None:
    frame = _separable_frame()
    preprocessor = Preprocessor(strict_registry=False)
    preprocessor.fit(frame, ["signal", "noise"])
    transformed = preprocessor.transform(frame)
    assert transformed["signal"].tolist() == frame["signal"].astype(float).tolist()


def test_search_windows_exclude_exposed_seasons() -> None:
    windows = search_windows(HISTORICAL_TRAINING_SEASONS, min_train_seasons=4)
    scored = [window.score_season for window in windows]
    assert scored == ["2020/2021", "2021/2022", "2022/2023"]
    assert not set(scored) & set(EXPOSED_EVALUATION_SEASONS)
    with pytest.raises(ValueError, match="exposed"):
        assert_development_seasons(["2022/2023", "2024/2025"], purpose="hyperparameter search")


def test_grid_search_does_not_fit_exposed_rows() -> None:
    records = []
    cursor = 0
    for season in HISTORICAL_TRAINING_SEASONS:
        for offset in range(9):
            result = CLASS_ORDER[offset % 3]
            records.append(_match_row(cursor, season, result, signal=float(CLASS_ORDER.index(result))))
            cursor += 1
    for offset in range(6):
        records.append(_match_row(cursor, "2024/2025", "H", signal=0.0))
        records[-1]["match_result"] = "NOT_A_RESULT"
        cursor += 1
    frame = pd.DataFrame(records)
    config = _config()
    result = run_grid_search(frame, ["signal"], "xgboost", config.xgboost_grid, config, strict_registry=False)
    assert result["exposed_seasons_used"] is False
    assert result["development_validation_used"] is False
    assert all(fold["score_season"] not in EXPOSED_EVALUATION_SEASONS for trial in result["trials"] for fold in trial["folds"])


def test_protocol_holds_out_exposed_and_ongoing_seasons() -> None:
    records = []
    cursor = 0
    for season in ("2022/2023", "2023/2024", "2024/2025", "2025/2026", "2026/2027"):
        for offset in range(3):
            records.append(_match_row(cursor, season, CLASS_ORDER[offset]))
            cursor += 1
    frame = pd.DataFrame(records)
    parts = protocol_frames(frame, _config(), date(2026, 11, 1))
    assert set(parts.train["season_name"]) == {"2022/2023"}
    assert set(parts.validation["season_name"]) == {"2023/2024"}
    assert set(parts.exposed["season_name"]) == {"2024/2025", "2025/2026"}
    assert "2026/2027" in parts.excluded_ongoing
    assert parts.train["kickoff_time"].max() < parts.validation["kickoff_time"].min()
    assert parts.validation["kickoff_time"].max() < parts.exposed["kickoff_time"].min()


def test_config_rejects_exposed_training_seasons(tmp_path) -> None:
    source = json_config()
    source["train_seasons"] = ["2024/2025"]
    path = tmp_path / "advanced-ml.json"
    path.write_text(json.dumps(source), encoding="utf-8")
    with pytest.raises(ValueError, match="historical"):
        load_advanced_config(path)


def test_model_refit_and_reload_match(tmp_path) -> None:
    frame = _separable_frame()
    for algorithm in ("xgboost", "lightgbm"):
        first = fit_booster(algorithm, frame, ["signal", "noise"], _params(algorithm), seed=11, n_jobs=1, strict_registry=False)
        second = fit_booster(algorithm, frame, ["signal", "noise"], _params(algorithm), seed=11, n_jobs=1, strict_registry=False)
        assert predictions_match(first.predict_proba(frame), second.predict_proba(frame))
        directory = tmp_path / algorithm
        save_fitted_model(first, directory, {"model_name": algorithm, "dataset_variant": "synthetic"})
        loaded, _metadata = load_fitted_model(directory)
        assert loaded.parameters["n_estimators"] == first.trees
        assert predictions_match(first.predict_proba(frame), loaded.predict_proba(frame))


def test_metrics_match_the_published_definitions() -> None:
    frame = _separable_frame().iloc[:6].reset_index(drop=True)
    model = fit_booster("lightgbm", frame, ["signal"], _params("lightgbm", trees=4), seed=3, n_jobs=1, strict_registry=False)
    scored = score_frame(model, frame, model_name="lightgbm_synthetic", model_version="1.0.0", minimum_segment_matches=100)
    loss = multiclass_log_loss(scored["predictions"], frame["match_result"])
    brier = multiclass_brier_score(scored["predictions"], frame["match_result"])
    assert scored["metrics"]["log_loss"] == loss["log_loss"]
    assert scored["metrics"]["brier_score"] == brier
    assert per_match_log_loss(model.predict_proba(frame), frame["match_result"]).mean() == pytest.approx(loss["log_loss"])
    assert set(per_class_log_loss(scored["predictions"], frame["match_result"])) == {"H", "D", "A"}


def test_ledger_rejects_duplicate_and_fabricated_timestamps() -> None:
    frame = _separable_frame().iloc[:3].reset_index(drop=True)
    probabilities = np.asarray([[0.5, 0.3, 0.2], [0.2, 0.6, 0.2], [0.2, 0.2, 0.6]])
    rows = ledger_rows(
        frame,
        probabilities,
        model_name="xgboost_A",
        model_version="1.0.0",
        dataset_variant="A",
        dataset_fingerprint="abc",
        evaluation_fold="development_validation",
        evaluation_role="development_validation",
        probability_label="uncalibrated",
    )
    validate_ledger(pd.DataFrame(rows))
    with pytest.raises(ValueError, match="more than one prediction"):
        validate_ledger(pd.DataFrame(rows + rows))
    rows[0]["logged_at"] = "2026-01-01T00:00:00+00:00"
    with pytest.raises(ValueError, match="fabricated"):
        validate_ledger(pd.DataFrame(rows))


def test_prospective_rows_require_a_real_pre_kickoff_timestamp() -> None:
    future = {
        "evaluation_role": "prospective",
        "logged_at": "2026-11-01T12:00:00+00:00",
        "kickoff_time": "2026-11-02T15:00:00+00:00",
        "home_win_probability": 0.5,
        "draw_probability": 0.25,
        "away_win_probability": 0.25,
        "actual_result": None,
        "class_order": "H,D,A",
    }
    validate_prospective_row(future)
    retrospective = dict(future)
    retrospective["kickoff_time"] = "2020-01-01T15:00:00+00:00"
    with pytest.raises(ValueError, match="before kickoff"):
        validate_prospective_row(retrospective)
    finished = dict(future)
    finished["actual_result"] = "H"
    with pytest.raises(ValueError, match="observed result"):
        validate_prospective_row(finished)


def test_dataset_variants_are_aligned_and_cross_features_are_separated() -> None:
    left = _separable_frame().iloc[:4].reset_index(drop=True)
    right = left.copy()
    extra = left.copy()
    extra["match_id"] = extra["match_id"].astype(str) + "-other"
    assert_aligned({"A": left, "B": right, "C": left.copy()})
    with pytest.raises(ValueError, match="aligned"):
        assert_aligned({"A": left, "B": extra, "C": left})
    league = feature_columns_for_variant("A")
    schedule = feature_columns_for_variant("B")
    full = feature_columns_for_variant("C")
    assert "rest_days_difference_all_comp" not in league
    assert "rest_days_difference_all_comp" in schedule
    assert "home_recent_cup_win_rate" not in schedule
    assert "home_recent_cup_win_rate" in full
    assert set(SCHEDULE_FEATURE_NAMES).isdisjoint(FEATURE_NAMES)
    groups = ablation_column_sets(pd.DataFrame(columns=["elo_difference", *SCHEDULE_FEATURE_NAMES, "home_recent_cup_win_rate"]))
    assert "home_recent_cup_win_rate" not in groups["league_plus_schedule"]
    assert "home_recent_cup_win_rate" in groups["league_plus_cup_performance"]


def test_phase3_artifact_directories_are_protected(tmp_path) -> None:
    with pytest.raises(RuntimeError):
        assert_output_directory(ML_ROOT / "artifacts")
    with pytest.raises(RuntimeError):
        assert_output_directory(ML_ROOT / "artifacts" / "models" / "elo_baseline")
    assert assert_output_directory(tmp_path) == tmp_path.resolve()


def test_published_config_keeps_the_phase4_seasons() -> None:
    config = load_advanced_config(ROOT / "config" / "advanced-ml.json")
    assert config.validation_seasons == ("2023/2024",)
    assert config.exposed_seasons == EXPOSED_EVALUATION_SEASONS
    assert "2026/2027" not in config.train_seasons


def _config() -> AdvancedConfig:
    return AdvancedConfig(
        config_version="1.0.0",
        dataset_dir="synthetic",
        artifact_dir="synthetic",
        random_seed=5,
        n_jobs=1,
        early_stopping_rounds=2,
        minimum_segment_matches=80,
        missing_indicator_min_rate=0.01,
        missing_indicator_max_rate=0.99,
        walk_forward_min_train_seasons=4,
        bootstrap_resamples=20,
        permutation_repeats=1,
        train_seasons=HISTORICAL_TRAINING_SEASONS,
        validation_seasons=("2023/2024",),
        exposed_seasons=EXPOSED_EVALUATION_SEASONS,
        xgboost_grid=(_params("xgboost", trees=6),),
        lightgbm_grid=(_params("lightgbm", trees=6),),
    )


def json_config() -> dict[str, object]:
    config = _config()
    return config.to_dict()
