"""Dixon–Coles extension of the independent Poisson model.

The low-score correction is

```
tau(0, 0) = 1 - lambda_home * lambda_away * rho
tau(0, 1) = 1 + lambda_home * rho
tau(1, 0) = 1 + lambda_away * rho
tau(1, 1) = 1 - rho
tau(x, y) = 1 otherwise
```

``rho`` is estimated from the training rows. The fit starts at the Poisson
solution, estimates ``rho`` with the team strengths held fixed, then refines
all parameters jointly. If the joint step fails, the two-step solution is kept
and the optimizer message records that fact. A negative tau is rejected.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
from scipy.optimize import minimize

from football_analytics_ml.models.base import OptimizationError
from football_analytics_ml.models.poisson import (
    PoissonModel,
    _Design,
    _initial_theta,
    _optimization_usable,
    _poisson_gradient,
    _poisson_objective,
    _rates,
)

DIXON_COLES_VERSION = "1.0.0"
_INVALID_OBJECTIVE = 1e8


class DixonColesModel(PoissonModel):
    name = "dixon_coles"
    version = DIXON_COLES_VERSION

    def __init__(
        self,
        *,
        regularization: float = 0.5,
        time_decay_per_year: float = 0.0,
        max_goals: int = 12,
    ) -> None:
        super().__init__(
            regularization=regularization,
            time_decay_per_year=time_decay_per_year,
            max_goals=max_goals,
        )
        self._rho = 0.0

    @property
    def rho(self) -> float:
        return float(self._rho)

    def fit(self, frame: pd.DataFrame) -> None:
        from football_analytics_ml.models.base import InsufficientDataError, require_columns, require_results

        require_results(frame)
        require_columns(frame, ("home_team_id", "away_team_id", "kickoff_time"))
        design = _Design.from_frame(frame, self.time_decay_per_year)
        if design.n_matches < 2 or design.n_teams < 2:
            raise InsufficientDataError("Dixon–Coles fit needs at least two teams and two matches")
        poisson_theta = _fit_poisson_start(design, self.regularization)
        rho = _fit_rho(poisson_theta, design)
        joint = minimize(
            fun=lambda theta: _dixon_coles_objective(theta, design, self.regularization),
            x0=np.append(poisson_theta, rho),
            jac=lambda theta: _dixon_coles_gradient(theta, design, self.regularization),
            method="L-BFGS-B",
            bounds=[*_poisson_bounds_open(design.n_teams), (-0.2, 0.2)],
            options={"maxiter": 1000, "ftol": 1e-10},
        )
        if (
            _optimization_usable(joint, lambda theta: _dixon_coles_gradient(theta, design, self.regularization))
            and np.isfinite(joint.fun)
            and joint.fun < _INVALID_OBJECTIVE / 10
        ):
            theta = np.asarray(joint.x[:-1], dtype=float)
            rho = float(joint.x[-1])
            message = str(joint.message)
            iterations = int(joint.nit)
            objective = float(joint.fun)
            method = "joint"
        else:
            theta = poisson_theta
            message = f"joint refinement failed ({joint.message}); kept the two-step estimate"
            iterations = int(joint.nit)
            objective = float(_dixon_coles_objective(np.append(theta, rho), design, self.regularization))
            method = "two_step"
            if objective >= _INVALID_OBJECTIVE / 10:
                raise OptimizationError(f"Dixon–Coles optimization failed: {joint.message}")
        self._store(design.teams, theta, type("Opt", (), {"message": message, "nit": iterations, "fun": objective})())
        self._rho = rho
        self._training_matches = design.n_matches
        self._optimizer["method"] = method
        self._optimizer["rho"] = rho
        _reject_negative_training_weights(self, design)

    def parameters(self) -> dict[str, Any]:
        payload = super().parameters()
        if payload:
            payload["rho"] = self._rho
        return payload

    def metadata(self) -> dict[str, Any]:
        payload = super().metadata()
        payload["description"] = "Dixon–Coles low-score correction on top of shrunk Poisson rates."
        payload["dependency_parameter"] = "rho estimated from training matches only"
        return payload

    @classmethod
    def from_parameters(cls, parameters: dict[str, Any]) -> DixonColesModel:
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
        model._rho = float(parameters["rho"])
        model._optimizer = dict(parameters.get("optimizer", {}))
        model._training_matches = int(parameters["training_matches"])
        return model


def _fit_poisson_start(design: _Design, regularization: float) -> np.ndarray:
    result = minimize(
        fun=lambda theta: _poisson_objective(theta, design, regularization),
        x0=_initial_theta(design),
        jac=lambda theta: _poisson_gradient(theta, design, regularization),
        method="L-BFGS-B",
        bounds=_poisson_bounds_open(design.n_teams),
        options={"maxiter": 1000, "ftol": 1e-10},
    )
    if not _optimization_usable(result, lambda theta: _poisson_gradient(theta, design, regularization)):
        raise OptimizationError(f"Dixon–Coles could not fit the Poisson start: {result.message}")
    return np.asarray(result.x, dtype=float)


def _fit_rho(theta: np.ndarray, design: _Design) -> float:
    def objective(rho: float) -> float:
        value = _dixon_coles_objective(np.append(theta, rho), design, regularization=0.0)
        return value

    result = minimize(fun=lambda x: objective(float(x[0])), x0=np.array([-0.05]), method="L-BFGS-B", bounds=[(-0.2, 0.2)])
    if not result.success or not np.isfinite(result.fun) or result.fun >= _INVALID_OBJECTIVE / 10:
        raise OptimizationError(f"Dixon–Coles rho optimization failed: {result.message}")
    return float(result.x[0])


def _poisson_bounds_open(n_teams: int) -> list[tuple[float | None, float | None]]:
    bounds: list[tuple[float | None, float | None]] = [(None, None)] * (2 * n_teams)
    bounds.append((-1.5, 1.5))
    bounds.append((-2.0, 2.0))
    return bounds


def _tau_derivatives(
    lambda_home: np.ndarray,
    lambda_away: np.ndarray,
    home_goals: np.ndarray,
    away_goals: np.ndarray,
    rho: float,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
    log_tau = np.zeros(len(home_goals), dtype=float)
    d_home = np.zeros(len(home_goals), dtype=float)
    d_away = np.zeros(len(home_goals), dtype=float)
    d_rho = np.zeros(len(home_goals), dtype=float)

    zero_zero = (home_goals == 0) & (away_goals == 0)
    tau = 1.0 - lambda_home * lambda_away * rho
    if np.any(tau[zero_zero] <= 1e-8):
        return None
    log_tau[zero_zero] = np.log(tau[zero_zero])
    d_home[zero_zero] = (-lambda_away[zero_zero] * rho) / tau[zero_zero]
    d_away[zero_zero] = (-lambda_home[zero_zero] * rho) / tau[zero_zero]
    d_rho[zero_zero] = (-lambda_home[zero_zero] * lambda_away[zero_zero]) / tau[zero_zero]

    zero_one = (home_goals == 0) & (away_goals == 1)
    tau = 1.0 + lambda_home * rho
    if np.any(tau[zero_one] <= 1e-8):
        return None
    log_tau[zero_one] = np.log(tau[zero_one])
    d_home[zero_one] = rho / tau[zero_one]
    d_rho[zero_one] = lambda_home[zero_one] / tau[zero_one]

    one_zero = (home_goals == 1) & (away_goals == 0)
    tau = 1.0 + lambda_away * rho
    if np.any(tau[one_zero] <= 1e-8):
        return None
    log_tau[one_zero] = np.log(tau[one_zero])
    d_away[one_zero] = rho / tau[one_zero]
    d_rho[one_zero] = lambda_away[one_zero] / tau[one_zero]

    one_one = (home_goals == 1) & (away_goals == 1)
    tau_draw = 1.0 - rho
    if tau_draw <= 1e-8:
        return None
    log_tau[one_one] = np.log(tau_draw)
    d_rho[one_one] = -1.0 / tau_draw
    return log_tau, d_home, d_away, d_rho


def _dixon_coles_objective(theta: np.ndarray, design: _Design, regularization: float) -> float:
    rho = float(theta[-1])
    lambda_home, lambda_away = _rates(theta[:-1], design)
    terms = _tau_derivatives(lambda_home, lambda_away, design.home_goals, design.away_goals, rho)
    if terms is None:
        return _INVALID_OBJECTIVE + 1e4 * rho * rho
    poisson_part = _poisson_objective(theta[:-1], design, regularization)
    return float(poisson_part - np.sum(design.weights * terms[0]))


def _dixon_coles_gradient(theta: np.ndarray, design: _Design, regularization: float) -> np.ndarray:
    rho = float(theta[-1])
    lambda_home, lambda_away = _rates(theta[:-1], design)
    terms = _tau_derivatives(lambda_home, lambda_away, design.home_goals, design.away_goals, rho)
    gradient = np.zeros_like(theta)
    if terms is None:
        gradient[-1] = 2e4 * rho
        return gradient
    _, d_home, d_away, d_rho = terms
    gradient[:-1] = _poisson_gradient(theta[:-1], design, regularization)
    home_chain = design.weights * d_home * lambda_home
    away_chain = design.weights * d_away * lambda_away
    n_teams = design.n_teams
    np.add.at(gradient[:n_teams], design.home_index, -home_chain)
    np.add.at(gradient[n_teams : 2 * n_teams], design.away_index, -home_chain)
    gradient[2 * n_teams] -= float(home_chain.sum())
    gradient[2 * n_teams + 1] -= float(home_chain.sum())
    np.add.at(gradient[:n_teams], design.away_index, -away_chain)
    np.add.at(gradient[n_teams : 2 * n_teams], design.home_index, -away_chain)
    gradient[2 * n_teams + 1] -= float(away_chain.sum())
    gradient[-1] = -float(np.sum(design.weights * d_rho))
    return gradient


def _reject_negative_training_weights(model: DixonColesModel, design: _Design) -> None:
    rates = [model.rates(model._teams[home], model._teams[away]) for home, away in zip(design.home_index, design.away_index, strict=True)]
    lambda_home = np.asarray([item[0] for item in rates])
    lambda_away = np.asarray([item[1] for item in rates])
    if _tau_derivatives(lambda_home, lambda_away, design.home_goals, design.away_goals, model._rho) is None:
        raise OptimizationError("Dixon–Coles fit produced a negative low-score weight")
