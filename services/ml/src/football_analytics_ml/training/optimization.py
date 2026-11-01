"""Small grids over training and validation rows.

The final test frame is not an argument of this module. Changing it cannot
change the selected parameters.
"""

from __future__ import annotations

import time
from collections.abc import Callable
from typing import Any

import pandas as pd

from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.base import PredictionModel
from football_analytics_ml.models.dixon_coles import DixonColesModel
from football_analytics_ml.models.elo_baseline import EloBaseline
from football_analytics_ml.models.historical_baseline import HistoricalBaseline
from football_analytics_ml.models.poisson import PoissonModel
from football_analytics_ml.models.registry import CompetitionBundle
from football_analytics_ml.training.configuration import TrainingConfig

ModelBuilder = Callable[[dict[str, Any]], PredictionModel | CompetitionBundle]


def select_parameters(
    train: pd.DataFrame,
    validation: pd.DataFrame,
    config: TrainingConfig,
    *,
    dataset_elo: dict[str, float],
    history: pd.DataFrame,
) -> dict[str, Any]:
    """Choose one parameter set per model by validation log loss, then Brier score."""
    if set(train["match_id"].astype(str)) & set(validation["match_id"].astype(str)):
        raise ValueError("tuning received overlapping train and validation matches")
    trials: list[dict[str, Any]] = []
    selected: dict[str, Any] = {}
    for model_name, candidates in _candidates(config, dataset_elo).items():
        best: dict[str, Any] | None = None
        for candidate in candidates:
            started = time.perf_counter()
            model = build_model(model_name, candidate, config, dataset_elo)
            model.fit(train)
            predictions = model.predict(validation, history=history)
            log_loss = multiclass_log_loss(predictions, validation["match_result"])
            brier = multiclass_brier_score(predictions, validation["match_result"])
            trial = {
                "model": model_name,
                "parameters": candidate,
                "validation_log_loss": log_loss["log_loss"],
                "validation_brier_score": brier,
                "validation_matches": int(len(validation)),
                "duration_seconds": time.perf_counter() - started,
                "split": "validation",
            }
            trials.append(trial)
            if best is None or (trial["validation_log_loss"], trial["validation_brier_score"]) < (
                best["validation_log_loss"],
                best["validation_brier_score"],
            ):
                best = trial
        if best is None:
            raise RuntimeError(f"no candidate was evaluated for {model_name}")
        selected[model_name] = best
    return {"selected": selected, "trials": trials, "test_rows_read": False}


def build_model(
    model_name: str,
    parameters: dict[str, Any],
    config: TrainingConfig,
    dataset_elo: dict[str, float],
) -> PredictionModel | CompetitionBundle:
    if model_name == HistoricalBaseline.name:
        return HistoricalBaseline(smoothing_alpha=float(parameters["smoothing_alpha"]))

    def elo_factory() -> EloBaseline:
        return EloBaseline(
            regularization_c=float(parameters["regularization_c"]),
            random_seed=config.random_seed,
            elo_k_factor=parameters.get("elo_k_factor"),
            elo_home_advantage=parameters.get("elo_home_advantage"),
            elo_initial_rating=dataset_elo["initial_rating"],
            elo_offseason_regression=dataset_elo["offseason_regression"],
            result_availability_delay_hours=config.result_availability_delay_hours,
            dataset_elo_k_factor=dataset_elo["k_factor"],
            dataset_elo_home_advantage=dataset_elo["home_advantage"],
        )

    def poisson_factory() -> PoissonModel:
        return PoissonModel(
            regularization=float(parameters["regularization"]),
            time_decay_per_year=float(parameters["time_decay_per_year"]),
            max_goals=config.max_goals,
        )

    def dixon_factory() -> DixonColesModel:
        return DixonColesModel(
            regularization=float(parameters["regularization"]),
            time_decay_per_year=float(parameters["time_decay_per_year"]),
            max_goals=config.max_goals,
        )

    factories: dict[str, tuple[str, Callable[[], PredictionModel]]] = {
        EloBaseline.name: (EloBaseline.version, elo_factory),
        PoissonModel.name: (PoissonModel.version, poisson_factory),
        DixonColesModel.name: (DixonColesModel.version, dixon_factory),
    }
    version, factory = factories[model_name]
    return CompetitionBundle(model_name, version, factory)


def _candidates(config: TrainingConfig, dataset_elo: dict[str, float]) -> dict[str, list[dict[str, Any]]]:
    historical = [{"smoothing_alpha": value} for value in config.historical_smoothing_grid]
    elo: list[dict[str, Any]] = []
    if config.tune_elo_rating_parameters:
        for regularization_c in config.elo_regularization_grid:
            for k_factor in config.elo_k_grid:
                for home_advantage in config.elo_home_advantage_grid:
                    elo.append(
                        {
                            "regularization_c": regularization_c,
                            "elo_k_factor": k_factor,
                            "elo_home_advantage": home_advantage,
                        }
                    )
    else:
        for regularization_c in config.elo_regularization_grid:
            elo.append(
                {
                    "regularization_c": regularization_c,
                    "elo_k_factor": dataset_elo["k_factor"],
                    "elo_home_advantage": dataset_elo["home_advantage"],
                }
            )
    poisson = [
        {"regularization": regularization, "time_decay_per_year": decay}
        for regularization in config.poisson_regularization_grid
        for decay in config.poisson_time_decay_grid
    ]
    dixon = [
        {"regularization": regularization, "time_decay_per_year": decay}
        for regularization in config.dixon_coles_regularization_grid
        for decay in config.dixon_coles_time_decay_grid
    ]
    return {
        HistoricalBaseline.name: historical,
        EloBaseline.name: elo,
        PoissonModel.name: poisson,
        DixonColesModel.name: dixon,
    }
