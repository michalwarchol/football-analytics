"""Evaluation, chronological protocol, and tuning isolation."""

from __future__ import annotations

import inspect
from datetime import date

import numpy as np
import pandas as pd
import pytest

from football_analytics_ml.evaluation.calibration import calibration_report
from football_analytics_ml.evaluation.comparisons import compare_models
from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.evaluation.walk_forward import season_walk_forward
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities
from football_analytics_ml.models.historical_baseline import HistoricalBaseline
from football_analytics_ml.training.configuration import TrainingConfig
from football_analytics_ml.training.optimization import select_parameters
from football_analytics_ml.training.pipeline import resolve_protocol
from test_statistical_models import league_frame


def _prediction(match_id: str, home: float, draw: float, away: float) -> MatchPrediction:
    return MatchPrediction(
        match_id=match_id,
        model="example",
        model_version="1.0.0",
        probabilities=OutcomeProbabilities(home, draw, away),
    )


def test_brier_and_log_loss_definitions() -> None:
    predictions = [
        _prediction("a", 0.9, 0.05, 0.05),
        _prediction("b", 0.2, 0.5, 0.3),
    ]
    results = pd.Series(["H", "D"])
    assert multiclass_log_loss(predictions, results)["log_loss"] == pytest.approx((np.log(1 / 0.9) + np.log(1 / 0.5)) / 2)
    expected_brier = ((0.1**2 + 0.05**2 + 0.05**2) + (0.2**2 + 0.5**2 + 0.3**2)) / 2
    assert multiclass_brier_score(predictions, results) == pytest.approx(expected_brier)


def test_calibration_does_not_refit_probabilities() -> None:
    predictions = [_prediction(f"m{i}", 0.6, 0.25, 0.15) for i in range(20)]
    before = [item.probabilities.as_array() for item in predictions]
    report = calibration_report(predictions, pd.Series(["H"] * 12 + ["D"] * 8))
    after = [item.probabilities.as_array() for item in predictions]
    assert before == after
    assert report["fitted_on_evaluation_rows"] is False
    assert "H" in report and "D" in report and "A" in report


def test_walk_forward_respects_cutoffs() -> None:
    frame = league_frame(matches_per_team_pair=2, seasons=5)
    result = season_walk_forward(
        frame,
        factory=lambda: HistoricalBaseline(smoothing_alpha=1.0),
        min_train_seasons=2,
        test_seasons=1,
        result_availability_delay_hours=3,
    )
    assert result["hyperparameters_searched"] is False
    assert result["folds"]
    for fold in result["folds"]:
        assert fold["train_kickoff_max"] < fold["test_cutoff_min"]
    predicted = {item["matchId"] for item in result["predictions"]}
    assert len(predicted) == len(result["predictions"])


def test_split_protocol_and_overlap() -> None:
    frame = league_frame(seasons=6, matches_per_team_pair=1)
    # Rename seasons onto the configured ten-year labels used by a shorter sample.
    names = [
        "2016/2017",
        "2017/2018",
        "2018/2019",
        "2019/2020",
        "2020/2021",
        "2021/2022",
    ]
    mapping = dict(zip(sorted(frame["season_name"].unique()), names, strict=True))
    frame["season_name"] = frame["season_name"].map(mapping)
    config = _config(tuple(names[:4]), ("2020/2021",), ("2021/2022",))
    protocol = resolve_protocol(frame, config, date(2026, 11, 1))
    assert protocol["name"] == "adjusted"
    split = protocol["split"]
    identifiers = set(split.train["match_id"]) | set(split.validation["match_id"]) | set(split.test["match_id"])
    assert len(identifiers) == len(split.train) + len(split.validation) + len(split.test)
    one_season = frame.loc[frame["season_name"] == "2016/2017"].copy()
    # A second season name is required before any performance split is produced.
    assert resolve_protocol(one_season, config, date(2026, 11, 1))["split"] is None


def test_tuning_signature_excludes_the_test_block() -> None:
    parameters = inspect.signature(select_parameters).parameters
    assert "test" not in parameters
    frame = league_frame(seasons=3, matches_per_team_pair=1)
    train = frame.loc[frame["season_name"] == frame["season_name"].iloc[0]]
    validation = frame.loc[frame["season_name"] == frame["season_name"].unique()[1]]
    test = frame.loc[frame["season_name"] == frame["season_name"].unique()[2]].copy()
    test["match_result"] = "H"
    config = _config(("2016/2017",), ("2017/2018",), ("2018/2019",))
    config = _replace(config, historical_smoothing_grid=(1.0,), elo_regularization_grid=(1.0,), poisson_regularization_grid=(0.5,), poisson_time_decay_grid=(0.0,), dixon_coles_regularization_grid=(0.5,), dixon_coles_time_decay_grid=(0.0,))
    dataset_elo = {"initial_rating": 1500.0, "k_factor": 20.0, "home_advantage": 100.0, "offseason_regression": 0.0}
    # Only the first two blocks are passed. The altered test labels cannot be read.
    chosen = select_parameters(train.reset_index(drop=True), validation.reset_index(drop=True), config, dataset_elo=dataset_elo, history=frame)
    assert chosen["test_rows_read"] is False
    assert set(chosen["selected"]) == {"historical_baseline", "elo_baseline", "poisson", "dixon_coles"}


def test_models_can_be_ranked_on_the_same_matches() -> None:
    frame = league_frame(seasons=2, matches_per_team_pair=1)
    validation = frame.iloc[:12].reset_index(drop=True)
    historical = HistoricalBaseline(1.0)
    historical.fit(frame.iloc[12:])
    full = historical.predict(validation)
    partial = full[:-1]
    report = compare_models(
        {"full": full, "partial": partial},
        None,
        {"validation": validation, "test": validation.iloc[0:0]},
    )
    assert report["sample_note"]
    assert report["common_validation_matches"] == len(partial)
    assert report["accuracy_used_for_ranking"] is False
    assert report["test_used_for_ranking"] is False


def _config(train, validation, test) -> TrainingConfig:
    return TrainingConfig(
        config_version="1.0.0",
        competitions=(("Example League", "Example"),),
        cutoff_hours=24,
        result_availability_delay_hours=3,
        sensitivity_delay_hours=24,
        dataset_dir="dataset",
        sensitivity_dataset_dir="dataset-24",
        rebuild_dataset=False,
        statistics_provider="footystats",
        train_seasons=train,
        validation_seasons=validation,
        test_seasons=test,
        exclude_ongoing_seasons=True,
        walk_forward_enabled=False,
        walk_forward_min_train_seasons=2,
        walk_forward_test_seasons=1,
        random_seed=42,
        artifact_dir="artifacts",
        minimum_segment_matches=80,
        historical_smoothing_grid=(0.5, 1.0),
        elo_regularization_grid=(1.0,),
        tune_elo_rating_parameters=False,
        elo_k_grid=(20.0,),
        elo_home_advantage_grid=(100.0,),
        poisson_regularization_grid=(0.2,),
        poisson_time_decay_grid=(0.0,),
        dixon_coles_regularization_grid=(0.2,),
        dixon_coles_time_decay_grid=(0.0,),
        max_goals=10,
    )


def _replace(config: TrainingConfig, **changes) -> TrainingConfig:
    payload = config.__dict__.copy()
    payload.update(changes)
    return TrainingConfig(**payload)
