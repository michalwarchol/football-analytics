"""Temperature scaling on a dedicated chronological season.

The primary models stay uncalibrated. This experiment fits a scalar temperature
on 2022/2023 predictions from a model that was not trained on that season, then
scores 2023/2024. It does not use the exposed seasons.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
from scipy.optimize import minimize_scalar

from football_analytics_ml.advanced.boosting import PROBABILITY_LABEL_UNCALIBRATED, fit_booster
from football_analytics_ml.advanced.config import AdvancedConfig
from football_analytics_ml.advanced.probabilities import validate_probability_matrix
from football_analytics_ml.advanced.protocol import assert_development_seasons
from football_analytics_ml.advanced.scoring import per_match_log_loss
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities
from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss

CALIBRATION_SEASON = "2022/2023"


def temperature_experiment(
    frame: pd.DataFrame,
    candidates: list[str],
    algorithm: str,
    parameters: dict[str, Any],
    trees: int,
    config: AdvancedConfig,
) -> dict[str, Any]:
    """Fit temperature before the development season and score that season."""
    train_seasons = tuple(season for season in config.train_seasons if season < CALIBRATION_SEASON)
    assert_development_seasons([*train_seasons, CALIBRATION_SEASON, *config.validation_seasons], purpose="calibration")
    if CALIBRATION_SEASON in config.validation_seasons or CALIBRATION_SEASON in config.exposed_seasons:
        raise ValueError("the calibration season is not separated from evaluation")
    seasons = frame["season_name"].astype(str)
    train = frame.loc[seasons.isin(train_seasons)]
    calibration = frame.loc[seasons.eq(CALIBRATION_SEASON)]
    evaluation = frame.loc[seasons.isin(config.validation_seasons)]
    model = fit_booster(
        algorithm,
        train,
        candidates,
        parameters,
        seed=config.random_seed,
        n_jobs=config.n_jobs,
        trees=trees,
        missing_indicator_min_rate=config.missing_indicator_min_rate,
        missing_indicator_max_rate=config.missing_indicator_max_rate,
    )
    calibration_probabilities = model.predict_proba(calibration)
    evaluation_probabilities = model.predict_proba(evaluation)
    temperature = _fit_temperature(calibration_probabilities, calibration["match_result"])
    calibrated = validate_probability_matrix(_apply_temperature(evaluation_probabilities, temperature))
    uncalibrated_predictions = _as_predictions(evaluation, evaluation_probabilities, algorithm)
    calibrated_predictions = _as_predictions(evaluation, calibrated, algorithm)
    uncalibrated_loss = multiclass_log_loss(uncalibrated_predictions, evaluation["match_result"])
    calibrated_loss = multiclass_log_loss(calibrated_predictions, evaluation["match_result"])
    uncalibrated_brier = multiclass_brier_score(uncalibrated_predictions, evaluation["match_result"])
    calibrated_brier = multiclass_brier_score(calibrated_predictions, evaluation["match_result"])
    improves_log_loss = float(calibrated_loss["log_loss"]) < float(uncalibrated_loss["log_loss"])
    improves_brier = calibrated_brier < uncalibrated_brier
    return {
        "method": "multiclass_temperature_scaling",
        "probability_label_before": PROBABILITY_LABEL_UNCALIBRATED,
        "probability_label_after": "temperature_scaled",
        "applied_to_primary_model": False,
        "reason_not_applied": (
            "The temperature model is trained without 2022/2023 and 2023/2024. "
            "The primary model is trained through 2022/2023 and stays uncalibrated. "
            "A full calibration layer can wait for Phase 5 unless this separated "
            "comparison improves both scores by a stable margin."
        ),
        "train_seasons": list(train_seasons),
        "calibration_season": CALIBRATION_SEASON,
        "evaluation_seasons": list(config.validation_seasons),
        "exposed_seasons_used": False,
        "temperature": temperature,
        "evaluation_matches": int(len(evaluation)),
        "uncalibrated_log_loss": uncalibrated_loss["log_loss"],
        "calibrated_log_loss": calibrated_loss["log_loss"],
        "uncalibrated_brier_score": uncalibrated_brier,
        "calibrated_brier_score": calibrated_brier,
        "improves_validation_log_loss": improves_log_loss,
        "improves_validation_brier_score": improves_brier,
        "log_loss_delta_calibrated_minus_uncalibrated": float(calibrated_loss["log_loss"]) - float(uncalibrated_loss["log_loss"]),
        "brier_delta_calibrated_minus_uncalibrated": calibrated_brier - uncalibrated_brier,
    }


def _fit_temperature(probabilities: np.ndarray, results: pd.Series) -> float:
    def objective(temperature: float) -> float:
        scaled = _apply_temperature(probabilities, float(temperature))
        return float(per_match_log_loss(scaled, results).mean())

    fitted = minimize_scalar(objective, bounds=(0.05, 5.0), method="bounded", options={"xatol": 1e-4})
    if not fitted.success:
        raise RuntimeError("temperature scaling did not converge")
    return float(fitted.x)


def _apply_temperature(probabilities: np.ndarray, temperature: float) -> np.ndarray:
    if temperature <= 0:
        raise ValueError("temperature must be positive")
    logits = np.log(np.clip(probabilities, 1e-15, 1.0))
    scaled = logits / temperature
    scaled -= scaled.max(axis=1, keepdims=True)
    exponentiated = np.exp(scaled)
    return exponentiated / exponentiated.sum(axis=1, keepdims=True)


def _as_predictions(frame: pd.DataFrame, probabilities: np.ndarray, model: str) -> list[MatchPrediction]:
    return [
        MatchPrediction(
            match_id=str(match_id),
            model=model,
            model_version="calibration-experiment",
            probabilities=OutcomeProbabilities(float(row[0]), float(row[1]), float(row[2])),
        )
        for match_id, row in zip(frame["match_id"].astype(str), probabilities, strict=True)
    ]
