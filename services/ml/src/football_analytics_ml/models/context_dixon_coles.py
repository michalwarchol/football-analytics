"""Dixon–Coles probabilities with the context Poisson log-rate adjustment.

The original Dixon–Coles model is unchanged. This variant keeps that model's
low-score correction and applies covariate shifts estimated with team strengths
held fixed. If a shifted rate makes a training tau weight negative, the
covariate step is rejected and the unadjusted Dixon–Coles rates are used.
"""

from __future__ import annotations

from typing import Any

import pandas as pd

from football_analytics_ml.models.base import (
    InsufficientDataError,
    MatchPrediction,
    OptimizationError,
    PredictionModel,
    require_columns,
    require_results,
)
from football_analytics_ml.models.context_poisson import ContextPoissonModel
from football_analytics_ml.models.dixon_coles import DixonColesModel
from football_analytics_ml.models.score_distribution import dixon_coles_tau, score_distribution

CONTEXT_DIXON_COLES_VERSION = "1.0.0"


class ContextDixonColesModel(PredictionModel):
    name = "context_dixon_coles"
    version = CONTEXT_DIXON_COLES_VERSION

    def __init__(self, features: list[str], *, regularization: float = 0.5, max_goals: int = 10) -> None:
        self.features = list(features)
        self.regularization = float(regularization)
        self.max_goals = int(max_goals)
        self._base = DixonColesModel(regularization=regularization, max_goals=max_goals)
        self._context = ContextPoissonModel(features, regularization=regularization, max_goals=max_goals)
        self._context_applied = False

    def fit(self, frame: pd.DataFrame) -> None:
        require_results(frame)
        require_columns(frame, ("home_team_id", "away_team_id", "kickoff_time", *self.features))
        self._base.fit(frame)
        try:
            self._context.fit(frame)
        except (OptimizationError, InsufficientDataError):
            self._context_applied = False
            return
        usable = frame.dropna(subset=self.features)
        for row in usable.itertuples(index=False):
            prediction = self._context.predict(pd.DataFrame([row._asdict()]))[0]
            if prediction.expected_goals is None:
                self._context_applied = False
                return
            for home_goals in (0, 1):
                for away_goals in (0, 1):
                    tau = dixon_coles_tau(
                        home_goals,
                        away_goals,
                        prediction.expected_goals.home,
                        prediction.expected_goals.away,
                        self._base.rho,
                    )
                    if tau <= 0:
                        self._context_applied = False
                        return
        self._context_applied = True

    def predict(self, frame: pd.DataFrame, *, history: pd.DataFrame | None = None) -> list[MatchPrediction]:
        self.ensure_fitted()
        if not self._context_applied:
            predictions = self._base.predict(frame, history=history)
            return [
                MatchPrediction(
                    match_id=item.match_id,
                    model=self.name,
                    model_version=self.version,
                    probabilities=item.probabilities,
                    expected_goals=item.expected_goals,
                    score_distribution=item.score_distribution,
                    markets=item.markets,
                    prediction_cutoff=item.prediction_cutoff,
                    competition_id=item.competition_id,
                    observed_score_probability=item.observed_score_probability,
                )
                for item in predictions
            ]
        adjusted = self._context.predict(frame, history=history)
        output: list[MatchPrediction] = []
        for item in adjusted:
            if item.expected_goals is None:
                raise RuntimeError("context Dixon–Coles expected a goal rate")
            distribution, probabilities, expected_goals, markets = score_distribution(
                item.expected_goals.home,
                item.expected_goals.away,
                rho=self._base.rho,
                max_goals=self.max_goals,
            )
            observed = None
            if "home_goals" in frame.columns and "away_goals" in frame.columns:
                matched = frame.loc[frame["match_id"].astype(str) == item.match_id]
                if not matched.empty and pd.notna(matched.iloc[0]["home_goals"]) and pd.notna(matched.iloc[0]["away_goals"]):
                    observed = distribution.probability(
                        int(matched.iloc[0]["home_goals"]),
                        int(matched.iloc[0]["away_goals"]),
                    )
            output.append(
                MatchPrediction(
                    match_id=item.match_id,
                    model=self.name,
                    model_version=self.version,
                    probabilities=probabilities,
                    expected_goals=expected_goals,
                    score_distribution=distribution,
                    markets=markets,
                    prediction_cutoff=item.prediction_cutoff,
                    competition_id=item.competition_id,
                    observed_score_probability=observed,
                )
            )
        return output

    def parameters(self) -> dict[str, Any]:
        return {
            "features": self.features,
            "context_applied": self._context_applied,
            "rho": self._base.rho,
            "base": self._base.parameters(),
            "context": self._context.parameters() if self._context_applied else None,
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "model": self.name,
            "model_version": self.version,
            "description": "Dixon–Coles low-score correction on context-adjusted Poisson rates.",
            "context_applied": self._context_applied,
            "original_model_preserved": True,
            "uses_target_match_result": False,
        }

