"""Poisson goal rates with training-estimated context covariates.

Team attack and defense stay on the original Poisson fit. Covariates then
shift log expected goals. Their coefficients are estimated from training rows
with those team strengths held fixed. No fatigue percentage is hard-coded.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
from scipy.optimize import minimize

from football_analytics_ml.models.base import (
    InsufficientDataError,
    MatchPrediction,
    MissingFeatureError,
    OptimizationError,
    PredictionModel,
    require_columns,
    require_results,
)
from football_analytics_ml.models.poisson import PoissonModel
from football_analytics_ml.models.score_distribution import score_distribution

CONTEXT_POISSON_VERSION = "1.0.0"


class ContextPoissonModel(PredictionModel):
    name = "context_poisson"
    version = CONTEXT_POISSON_VERSION

    def __init__(
        self,
        features: list[str],
        *,
        regularization: float = 0.5,
        max_goals: int = 10,
    ) -> None:
        if not features:
            raise ValueError("context Poisson requires at least one covariate")
        if regularization < 0:
            raise ValueError("regularization must be zero or positive")
        self.features = list(features)
        self.regularization = float(regularization)
        self.max_goals = int(max_goals)
        self._base = PoissonModel(regularization=regularization, max_goals=max_goals)
        self._home_beta: np.ndarray | None = None
        self._away_beta: np.ndarray | None = None
        self._mean: np.ndarray | None = None
        self._scale: np.ndarray | None = None
        self._context_applied = False

    def fit(self, frame: pd.DataFrame) -> None:
        require_results(frame)
        require_columns(frame, ("home_team_id", "away_team_id", "kickoff_time", *self.features))
        self._base.fit(frame)
        usable = frame.dropna(subset=self.features).reset_index(drop=True)
        if len(usable) < 4:
            raise InsufficientDataError("context Poisson needs at least four complete covariate rows")
        values = usable[self.features].to_numpy(dtype=float)
        self._mean = values.mean(axis=0)
        scale = values.std(axis=0)
        scale[scale == 0] = 1.0
        self._scale = scale
        scaled = (values - self._mean) / self._scale
        base_home = np.asarray(
            [self._base.rates(str(row.home_team_id), str(row.away_team_id))[0] for row in usable.itertuples(index=False)]
        )
        base_away = np.asarray(
            [self._base.rates(str(row.home_team_id), str(row.away_team_id))[1] for row in usable.itertuples(index=False)]
        )
        home_goals = usable["home_goals"].to_numpy(dtype=float)
        away_goals = usable["away_goals"].to_numpy(dtype=float)

        def objective(theta: np.ndarray) -> float:
            home_beta = theta[: len(self.features)]
            away_beta = theta[len(self.features) :]
            lambda_home = base_home * np.exp(scaled @ home_beta)
            lambda_away = base_away * np.exp(scaled @ away_beta)
            log_likelihood = (
                home_goals * np.log(lambda_home)
                - lambda_home
                + away_goals * np.log(lambda_away)
                - lambda_away
            )
            penalty = 0.5 * self.regularization * float(np.dot(theta, theta))
            return float(-log_likelihood.sum() + penalty)

        result = minimize(objective, np.zeros(2 * len(self.features)), method="L-BFGS-B")
        if not result.success or not np.isfinite(result.fun):
            raise OptimizationError(f"context Poisson covariate fit failed: {result.message}")
        self._home_beta = np.asarray(result.x[: len(self.features)], dtype=float)
        self._away_beta = np.asarray(result.x[len(self.features) :], dtype=float)
        self._context_applied = True

    def predict(self, frame: pd.DataFrame, *, history: pd.DataFrame | None = None) -> list[MatchPrediction]:
        del history
        self.ensure_fitted()
        require_columns(frame, ("match_id", "home_team_id", "away_team_id", *self.features))
        if not self._context_applied or self._home_beta is None or self._away_beta is None or self._mean is None or self._scale is None:
            raise InsufficientDataError("context Poisson has not been fitted")
        predictions: list[MatchPrediction] = []
        for row in frame.itertuples(index=False):
            values = []
            for feature in self.features:
                value = getattr(row, feature)
                if value is None or pd.isna(value):
                    raise MissingFeatureError(f"{feature} is missing for match {row.match_id}")
                values.append(float(value))
            scaled = (np.asarray(values, dtype=float) - self._mean) / self._scale
            base_home, base_away = self._base.rates(str(row.home_team_id), str(row.away_team_id))
            lambda_home = float(base_home * np.exp(float(scaled @ self._home_beta)))
            lambda_away = float(base_away * np.exp(float(scaled @ self._away_beta)))
            distribution, probabilities, expected_goals, markets = score_distribution(
                lambda_home,
                lambda_away,
                max_goals=self.max_goals,
            )
            observed = None
            home_goals = getattr(row, "home_goals", None)
            away_goals = getattr(row, "away_goals", None)
            if home_goals is not None and away_goals is not None and not pd.isna(home_goals) and not pd.isna(away_goals):
                observed = distribution.probability(int(home_goals), int(away_goals))
            cutoff = getattr(row, "prediction_cutoff", None)
            predictions.append(
                MatchPrediction(
                    match_id=str(row.match_id),
                    model=self.name,
                    model_version=self.version,
                    probabilities=probabilities,
                    expected_goals=expected_goals,
                    score_distribution=distribution,
                    markets=markets,
                    prediction_cutoff=None if cutoff is None or pd.isna(cutoff) else pd.Timestamp(cutoff).to_pydatetime(),
                    competition_id=None if not hasattr(row, "competition_id") else str(row.competition_id),
                    observed_score_probability=observed,
                )
            )
        return predictions

    def parameters(self) -> dict[str, Any]:
        return {
            "features": self.features,
            "regularization": self.regularization,
            "max_goals": self.max_goals,
            "context_applied": self._context_applied,
            "home_beta": None if self._home_beta is None else [float(value) for value in self._home_beta],
            "away_beta": None if self._away_beta is None else [float(value) for value in self._away_beta],
            "base": self._base.parameters(),
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "model": self.name,
            "model_version": self.version,
            "description": "Poisson team strengths plus a regularized log-rate covariate adjustment.",
            "unseen_team_prior": "attack = 0 and defense = 0",
            "covariates_estimated_from_training": True,
            "uses_target_match_result": False,
        }
