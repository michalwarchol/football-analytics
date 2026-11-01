"""Independent Poisson score model with shrunk team strengths.

For home team ``i`` and away team ``j``:

```
log(lambda_home) = intercept + home_advantage + attack_i + defense_j
log(lambda_away) = intercept + attack_j + defense_i
```

Attack and defense are penalized toward zero. A team that is missing from
training, including a newly promoted team, keeps those zeros and is treated
as an average attacking and defending side. The penalty is what identifies
the otherwise free level of attack and defense.

Time decay, when enabled, multiplies each match by ``exp(-xi * age_years)``
relative to the latest training kickoff. ``xi = 0`` weighs every match equally.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
from scipy.optimize import minimize

from football_analytics_ml.models.base import (
    InsufficientDataError,
    MatchPrediction,
    OptimizationError,
    PredictionModel,
    require_columns,
    require_results,
)
from football_analytics_ml.models.score_distribution import distribution_total_mass, probability_at, score_distribution

POISSON_VERSION = "1.0.0"


class PoissonModel(PredictionModel):
    name = "poisson"
    version = POISSON_VERSION

    def __init__(
        self,
        *,
        regularization: float = 0.5,
        time_decay_per_year: float = 0.0,
        max_goals: int = 12,
    ) -> None:
        if regularization < 0:
            raise ValueError("regularization must be zero or positive")
        if time_decay_per_year < 0:
            raise ValueError("time_decay_per_year must be zero or positive")
        self.regularization = float(regularization)
        self.time_decay_per_year = float(time_decay_per_year)
        self.max_goals = int(max_goals)
        self._teams: list[str] = []
        self._attack: np.ndarray | None = None
        self._defense: np.ndarray | None = None
        self._home_advantage: float | None = None
        self._intercept: float | None = None
        self._optimizer: dict[str, Any] = {}
        self._training_matches = 0

    def fit(self, frame: pd.DataFrame) -> None:
        require_results(frame)
        require_columns(frame, ("home_team_id", "away_team_id", "kickoff_time"))
        design = _Design.from_frame(frame, self.time_decay_per_year)
        if design.n_matches < 2 or design.n_teams < 2:
            raise InsufficientDataError("Poisson fit needs at least two teams and two matches")
        theta0 = _initial_theta(design)
        result = minimize(
            fun=lambda theta: _poisson_objective(theta, design, self.regularization),
            x0=theta0,
            jac=lambda theta: _poisson_gradient(theta, design, self.regularization),
            method="L-BFGS-B",
            bounds=_poisson_bounds(design.n_teams),
            options={"maxiter": 1000, "ftol": 1e-10},
        )
        if not _optimization_usable(result, lambda theta: _poisson_gradient(theta, design, self.regularization)):
            raise OptimizationError(f"Poisson optimization failed: {result.message}")
        self._store(design.teams, result.x, result)
        self._training_matches = design.n_matches

    def predict(self, frame: pd.DataFrame, *, history: pd.DataFrame | None = None) -> list[MatchPrediction]:
        del history
        self.ensure_fitted()
        require_columns(frame, ("match_id", "home_team_id", "away_team_id"))
        return [_prediction(self, row) for row in frame.itertuples(index=False)]

    def parameters(self) -> dict[str, Any]:
        if self._attack is None or self._defense is None or self._home_advantage is None or self._intercept is None:
            return {}
        return {
            "regularization": self.regularization,
            "time_decay_per_year": self.time_decay_per_year,
            "max_goals": self.max_goals,
            "teams": self._teams,
            "attack": [float(value) for value in self._attack],
            "defense": [float(value) for value in self._defense],
            "home_advantage": self._home_advantage,
            "intercept": self._intercept,
            "optimizer": self._optimizer,
            "training_matches": self._training_matches,
            "rho": 0.0,
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "model": self.name,
            "model_version": self.version,
            "description": "Independent Poisson goals with L2-shrunk attack and defense.",
            "unseen_team_prior": "attack = 0 and defense = 0",
            "uses_target_match_result": False,
            "uses_xg": False,
        }

    def rates(self, home_team_id: str, away_team_id: str) -> tuple[float, float]:
        self.ensure_fitted()
        assert self._attack is not None and self._defense is not None
        assert self._home_advantage is not None and self._intercept is not None
        index = {team_id: position for position, team_id in enumerate(self._teams)}
        attack_home = 0.0 if home_team_id not in index else float(self._attack[index[home_team_id]])
        defense_home = 0.0 if home_team_id not in index else float(self._defense[index[home_team_id]])
        attack_away = 0.0 if away_team_id not in index else float(self._attack[index[away_team_id]])
        defense_away = 0.0 if away_team_id not in index else float(self._defense[index[away_team_id]])
        lambda_home = float(np.exp(self._intercept + self._home_advantage + attack_home + defense_away))
        lambda_away = float(np.exp(self._intercept + attack_away + defense_home))
        return lambda_home, lambda_away

    @classmethod
    def from_parameters(cls, parameters: dict[str, Any]) -> PoissonModel:
        model = cls(
            regularization=float(parameters["regularization"]),
            time_decay_per_year=float(parameters["time_decay_per_year"]),
            max_goals=int(parameters["max_goals"]),
        )
        model._teams = [str(team_id) for team_id in parameters["teams"]]
        model._attack = np.asarray(parameters["attack"], dtype=float)
        model._defense = np.asarray(parameters["defense"], dtype=float)
        model._home_advantage = float(parameters["home_advantage"])
        model._intercept = float(parameters["intercept"])
        model._optimizer = dict(parameters.get("optimizer", {}))
        model._training_matches = int(parameters["training_matches"])
        return model

    def _store(self, teams: list[str], theta: np.ndarray, result: Any) -> None:
        n_teams = len(teams)
        self._teams = teams
        self._attack = np.asarray(theta[:n_teams], dtype=float)
        self._defense = np.asarray(theta[n_teams : 2 * n_teams], dtype=float)
        self._home_advantage = float(theta[2 * n_teams])
        self._intercept = float(theta[2 * n_teams + 1])
        self._optimizer = {
            "success": True,
            "message": str(result.message),
            "iterations": int(result.nit),
            "objective": float(result.fun),
        }


class _Design:
    def __init__(
        self,
        teams: list[str],
        home_index: np.ndarray,
        away_index: np.ndarray,
        home_goals: np.ndarray,
        away_goals: np.ndarray,
        weights: np.ndarray,
    ) -> None:
        self.teams = teams
        self.home_index = home_index
        self.away_index = away_index
        self.home_goals = home_goals
        self.away_goals = away_goals
        self.weights = weights
        self.n_teams = len(teams)
        self.n_matches = int(len(home_goals))

    @staticmethod
    def from_frame(frame: pd.DataFrame, time_decay_per_year: float) -> _Design:
        teams = sorted(set(frame["home_team_id"].astype(str)) | set(frame["away_team_id"].astype(str)))
        index = {team_id: position for position, team_id in enumerate(teams)}
        kickoffs = pd.to_datetime(frame["kickoff_time"], utc=True)
        if time_decay_per_year == 0:
            weights = np.ones(len(frame), dtype=float)
        else:
            age_years = (kickoffs.max() - kickoffs).dt.total_seconds().to_numpy() / (365.25 * 24 * 3600)
            weights = np.exp(-time_decay_per_year * age_years)
        return _Design(
            teams,
            np.asarray([index[team_id] for team_id in frame["home_team_id"].astype(str)], dtype=int),
            np.asarray([index[team_id] for team_id in frame["away_team_id"].astype(str)], dtype=int),
            frame["home_goals"].to_numpy(dtype=float),
            frame["away_goals"].to_numpy(dtype=float),
            weights,
        )


def _initial_theta(design: _Design) -> np.ndarray:
    mean_home = max(float(np.average(design.home_goals, weights=design.weights)), 0.05)
    mean_away = max(float(np.average(design.away_goals, weights=design.weights)), 0.05)
    theta = np.zeros(2 * design.n_teams + 2, dtype=float)
    theta[-2] = float(np.log(mean_home) - np.log(mean_away))
    theta[-1] = float(np.log(mean_away))
    return theta


def _rates(theta: np.ndarray, design: _Design) -> tuple[np.ndarray, np.ndarray]:
    n_teams = design.n_teams
    attack = theta[:n_teams]
    defense = theta[n_teams : 2 * n_teams]
    home_advantage = theta[2 * n_teams]
    intercept = theta[2 * n_teams + 1]
    log_home = intercept + home_advantage + attack[design.home_index] + defense[design.away_index]
    log_away = intercept + attack[design.away_index] + defense[design.home_index]
    return np.exp(log_home), np.exp(log_away)


def _poisson_objective(theta: np.ndarray, design: _Design, regularization: float) -> float:
    lambda_home, lambda_away = _rates(theta, design)
    log_likelihood = design.weights * (
        design.home_goals * np.log(lambda_home)
        - lambda_home
        + design.away_goals * np.log(lambda_away)
        - lambda_away
    )
    penalty = 0.5 * regularization * float(np.dot(theta[:-2], theta[:-2]))
    return float(-log_likelihood.sum() + penalty)


def _poisson_gradient(theta: np.ndarray, design: _Design, regularization: float) -> np.ndarray:
    lambda_home, lambda_away = _rates(theta, design)
    home_residual = design.weights * (design.home_goals - lambda_home)
    away_residual = design.weights * (design.away_goals - lambda_away)
    n_teams = design.n_teams
    gradient = np.zeros_like(theta)
    np.add.at(gradient[:n_teams], design.home_index, -home_residual)
    np.add.at(gradient[n_teams : 2 * n_teams], design.away_index, -home_residual)
    np.add.at(gradient[:n_teams], design.away_index, -away_residual)
    np.add.at(gradient[n_teams : 2 * n_teams], design.home_index, -away_residual)
    gradient[2 * n_teams] = -float(home_residual.sum())
    gradient[2 * n_teams + 1] = -float(home_residual.sum() + away_residual.sum())
    gradient[:-2] += regularization * theta[:-2]
    return gradient


def _poisson_bounds(n_teams: int) -> list[tuple[float | None, float | None]]:
    bounds: list[tuple[float | None, float | None]] = [(None, None)] * (2 * n_teams)
    bounds.append((-1.5, 1.5))
    bounds.append((-2.0, 2.0))
    return bounds


def _optimization_usable(result: Any, gradient) -> bool:
    """Accept a finite L-BFGS result, including an iteration limit with a flat gradient."""
    if not np.isfinite(getattr(result, "fun", np.nan)):
        return False
    if result.success:
        return True
    gradient_norm = float(np.linalg.norm(gradient(np.asarray(result.x, dtype=float))))
    return gradient_norm < 1e-3


def _prediction(model: PoissonModel, row: Any) -> MatchPrediction:
    lambda_home, lambda_away = model.rates(str(row.home_team_id), str(row.away_team_id))
    distribution, probabilities, expected, markets = score_distribution(
        lambda_home,
        lambda_away,
        rho=float(model.parameters().get("rho", 0.0)),
        max_goals=model.max_goals,
    )
    cutoff = getattr(row, "prediction_cutoff", None)
    parsed_cutoff = None if cutoff is None or pd.isna(cutoff) else pd.Timestamp(cutoff).to_pydatetime()
    observed = None
    if hasattr(row, "home_goals") and hasattr(row, "away_goals"):
        home_goals = getattr(row, "home_goals")
        away_goals = getattr(row, "away_goals")
        if home_goals is not None and away_goals is not None and not pd.isna(home_goals) and not pd.isna(away_goals):
            observed = probability_at(
                int(home_goals),
                int(away_goals),
                lambda_home,
                lambda_away,
                rho=float(model.parameters().get("rho", 0.0)),
                total_mass=distribution_total_mass(lambda_home, lambda_away, float(model.parameters().get("rho", 0.0))),
            )
    competition_id = getattr(row, "competition_id", None)
    return MatchPrediction(
        match_id=str(row.match_id),
        model=model.name,
        model_version=model.version,
        probabilities=probabilities,
        expected_goals=expected,
        score_distribution=distribution,
        markets=markets,
        prediction_cutoff=parsed_cutoff,
        competition_id=None if competition_id is None else str(competition_id),
        observed_score_probability=observed,
    )
