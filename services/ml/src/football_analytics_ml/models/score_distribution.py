"""Score distributions for independent Poisson and Dixon–Coles models.

The Dixon–Coles adjustment multiplies four low-score cells by ``tau`` and
leaves every other cell unchanged. The resulting weights do not sum to 1, so
every reported distribution is divided by its total mass. Cells outside the
finite grid stay in ``tail_probability``. The grid is extended until that tail
is below ``TAIL_LIMIT`` so conditioning on the grid does not move the
home/draw/away, over/under, or BTTS probabilities by a material amount.
"""

from __future__ import annotations

import math

import numpy as np
from scipy.stats import poisson

from football_analytics_ml.models.base import (
    DerivedMarkets,
    ExpectedGoals,
    InvalidPredictionError,
    OutcomeProbabilities,
    ScoreDistribution,
    validate_binary_pair,
    validate_outcome_probabilities,
)

TAIL_LIMIT = 1e-8
MAX_GOALS_CAP = 25


def dixon_coles_tau(home_goals: int, away_goals: int, lambda_home: float, lambda_away: float, rho: float) -> float:
    """Low-score correction from Dixon and Coles (1997)."""
    if home_goals == 0 and away_goals == 0:
        return 1.0 - lambda_home * lambda_away * rho
    if home_goals == 0 and away_goals == 1:
        return 1.0 + lambda_home * rho
    if home_goals == 1 and away_goals == 0:
        return 1.0 + lambda_away * rho
    if home_goals == 1 and away_goals == 1:
        return 1.0 - rho
    return 1.0


def score_distribution(
    lambda_home: float,
    lambda_away: float,
    *,
    rho: float = 0.0,
    max_goals: int = 12,
) -> tuple[ScoreDistribution, OutcomeProbabilities, ExpectedGoals, DerivedMarkets]:
    """Build a normalized score distribution and the markets it implies."""
    if max_goals < 1:
        raise InvalidPredictionError("max_goals must be at least 1")
    if not math.isfinite(lambda_home) or not math.isfinite(lambda_away):
        raise InvalidPredictionError("expected goal rates must be finite")
    if lambda_home <= 0 or lambda_away <= 0:
        raise InvalidPredictionError("expected goal rates must be positive")
    if not math.isfinite(rho):
        raise InvalidPredictionError("Dixon–Coles rho must be finite")

    limit = max_goals
    grid, captured, total_mass = _weighted_grid(lambda_home, lambda_away, rho, limit)
    while total_mass - captured > TAIL_LIMIT and limit < MAX_GOALS_CAP:
        limit += 2
        grid, captured, total_mass = _weighted_grid(lambda_home, lambda_away, rho, limit)
    tail = total_mass - captured
    if tail > 1e-4:
        raise InvalidPredictionError(
            f"score grid captured only {captured / total_mass:.6f} of the probability mass"
        )
    if total_mass <= 0 or not math.isfinite(total_mass):
        raise InvalidPredictionError("score distribution mass is not positive")
    normalized = grid / total_mass
    # The displayed matrix is conditional on the grid once the tail is negligible.
    conditional = normalized / normalized.sum()
    distribution = ScoreDistribution(
        max_goals=limit,
        matrix=tuple(tuple(float(value) for value in row) for row in conditional),
        captured_mass=float(captured / total_mass),
        tail_probability=float(tail / total_mass),
    )
    return (
        distribution,
        _outcomes(conditional),
        _expected_goals(conditional),
        _markets(conditional),
    )


def probability_at(
    home_goals: int,
    away_goals: int,
    lambda_home: float,
    lambda_away: float,
    *,
    rho: float,
    total_mass: float,
) -> float:
    """Normalized probability of one exact score, including scores outside a stored grid."""
    if home_goals < 0 or away_goals < 0:
        raise InvalidPredictionError("scores must be non-negative")
    if total_mass <= 0:
        raise InvalidPredictionError("score distribution mass is not positive")
    tau = dixon_coles_tau(home_goals, away_goals, lambda_home, lambda_away, rho)
    if tau < 0:
        raise InvalidPredictionError("Dixon–Coles correction produced a negative score weight")
    weight = tau * float(poisson.pmf(home_goals, lambda_home)) * float(poisson.pmf(away_goals, lambda_away))
    return float(weight / total_mass)


def distribution_total_mass(lambda_home: float, lambda_away: float, rho: float) -> float:
    """Closed total mass of the Dixon–Coles weights over every non-negative score."""
    tau_00 = dixon_coles_tau(0, 0, lambda_home, lambda_away, rho) - 1.0
    tau_01 = dixon_coles_tau(0, 1, lambda_home, lambda_away, rho) - 1.0
    tau_10 = dixon_coles_tau(1, 0, lambda_home, lambda_away, rho) - 1.0
    tau_11 = dixon_coles_tau(1, 1, lambda_home, lambda_away, rho) - 1.0
    p_home_0 = float(poisson.pmf(0, lambda_home))
    p_home_1 = float(poisson.pmf(1, lambda_home))
    p_away_0 = float(poisson.pmf(0, lambda_away))
    p_away_1 = float(poisson.pmf(1, lambda_away))
    return 1.0 + (
        tau_00 * p_home_0 * p_away_0
        + tau_01 * p_home_0 * p_away_1
        + tau_10 * p_home_1 * p_away_0
        + tau_11 * p_home_1 * p_away_1
    )


def _weighted_grid(
    lambda_home: float,
    lambda_away: float,
    rho: float,
    max_goals: int,
) -> tuple[np.ndarray, float, float]:
    goals = np.arange(max_goals + 1)
    home = poisson.pmf(goals, lambda_home)
    away = poisson.pmf(goals, lambda_away)
    grid = np.outer(home, away)
    _apply_tau(grid, lambda_home, lambda_away, rho)
    if np.any(grid < -1e-15):
        raise InvalidPredictionError("Dixon–Coles correction produced a negative score probability")
    grid = np.maximum(grid, 0.0)
    total_mass = distribution_total_mass(lambda_home, lambda_away, rho)
    if total_mass <= 0 or not math.isfinite(float(total_mass)):
        raise InvalidPredictionError("Dixon–Coles total mass is not positive")
    captured = float(grid.sum())
    return grid, captured, float(total_mass)


def _apply_tau(grid: np.ndarray, lambda_home: float, lambda_away: float, rho: float) -> None:
    if rho == 0.0:
        return
    grid[0, 0] *= dixon_coles_tau(0, 0, lambda_home, lambda_away, rho)
    grid[0, 1] *= dixon_coles_tau(0, 1, lambda_home, lambda_away, rho)
    grid[1, 0] *= dixon_coles_tau(1, 0, lambda_home, lambda_away, rho)
    grid[1, 1] *= dixon_coles_tau(1, 1, lambda_home, lambda_away, rho)


def _outcomes(matrix: np.ndarray) -> OutcomeProbabilities:
    home_goals, away_goals = np.indices(matrix.shape)
    return validate_outcome_probabilities(
        float(matrix[home_goals > away_goals].sum()),
        float(matrix[home_goals == away_goals].sum()),
        float(matrix[home_goals < away_goals].sum()),
    )


def _expected_goals(matrix: np.ndarray) -> ExpectedGoals:
    home_goals, away_goals = np.indices(matrix.shape)
    home = float((home_goals * matrix).sum())
    away = float((away_goals * matrix).sum())
    if not math.isfinite(home) or not math.isfinite(away):
        raise InvalidPredictionError("expected goals are not finite")
    return ExpectedGoals(home, away)


def _markets(matrix: np.ndarray) -> DerivedMarkets:
    home_goals, away_goals = np.indices(matrix.shape)
    total = home_goals + away_goals
    over, under = validate_binary_pair(
        float(matrix[total >= 3].sum()),
        float(matrix[total <= 2].sum()),
        left_name="over2_5",
        right_name="under2_5",
    )
    btts_yes, btts_no = validate_binary_pair(
        float(matrix[(home_goals >= 1) & (away_goals >= 1)].sum()),
        float(matrix[(home_goals == 0) | (away_goals == 0)].sum()),
        left_name="bttsYes",
        right_name="bttsNo",
    )
    return DerivedMarkets(over, under, btts_yes, btts_no)
