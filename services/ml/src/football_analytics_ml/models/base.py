"""Shared prediction contract for statistical football models.

Every model returns finite home/draw/away probabilities that sum to 1.
Score models also return a normalized score distribution and the markets
derived from that distribution. A probability is never treated as a certainty.
"""

from __future__ import annotations

import math
from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime
from typing import Any

import pandas as pd

MODEL_FORMAT = "football-analytics-statistical-model"
MODEL_FORMAT_VERSION = "1.0.0"
OUTCOME_LABELS: tuple[str, ...] = ("H", "D", "A")
PROBABILITY_SUM_TOLERANCE = 1e-8


class ModelError(Exception):
    """Base error for fitting, prediction, and artifact loading."""


class InvalidPredictionError(ModelError):
    """A prediction is non-finite, out of range, or not a distribution."""


class MissingFeatureError(ModelError):
    """A required input is null. The model does not replace it with zero."""


class InsufficientDataError(ModelError):
    """The training rows cannot support the requested fit."""


class OptimizationError(ModelError):
    """Numerical optimization failed. No parameters were accepted."""


class UnknownCompetitionError(ModelError):
    """Prediction was requested for a competition that was not fitted."""


@dataclass(frozen=True)
class OutcomeProbabilities:
    home_win: float
    draw: float
    away_win: float

    def as_dict(self) -> dict[str, float]:
        return {"homeWin": self.home_win, "draw": self.draw, "awayWin": self.away_win}

    def as_array(self) -> tuple[float, float, float]:
        return (self.home_win, self.draw, self.away_win)


@dataclass(frozen=True)
class ExpectedGoals:
    home: float
    away: float

    def as_dict(self) -> dict[str, float]:
        return {"home": self.home, "away": self.away}


@dataclass(frozen=True)
class ScoreDistribution:
    """Joint distribution of integer scores from 0 through ``max_goals``.

    ``matrix[home_goals][away_goals]`` is the probability conditional on both
    scores being inside the grid. ``captured_mass`` is the probability of that
    event before conditioning. ``tail_probability`` is the complementary mass.
    Markets use the conditional grid only when the tail is negligible.
    """

    max_goals: int
    matrix: tuple[tuple[float, ...], ...]
    captured_mass: float
    tail_probability: float

    def probability(self, home_goals: int, away_goals: int) -> float:
        if home_goals < 0 or away_goals < 0:
            raise InvalidPredictionError("score probabilities are defined for non-negative scores")
        if home_goals > self.max_goals or away_goals > self.max_goals:
            return 0.0
        return self.matrix[home_goals][away_goals]

    def as_dict(self) -> dict[str, Any]:
        return {
            "maxGoals": self.max_goals,
            "capturedMass": self.captured_mass,
            "tailProbability": self.tail_probability,
            "matrix": [list(row) for row in self.matrix],
        }


@dataclass(frozen=True)
class DerivedMarkets:
    over_2_5: float
    under_2_5: float
    btts_yes: float
    btts_no: float

    def as_dict(self) -> dict[str, float]:
        return {
            "over2_5": self.over_2_5,
            "under2_5": self.under_2_5,
            "bttsYes": self.btts_yes,
            "bttsNo": self.btts_no,
        }


@dataclass(frozen=True)
class MatchPrediction:
    match_id: str
    model: str
    model_version: str
    probabilities: OutcomeProbabilities
    expected_goals: ExpectedGoals | None = None
    score_distribution: ScoreDistribution | None = None
    markets: DerivedMarkets | None = None
    prediction_cutoff: datetime | None = None
    competition_id: str | None = None
    observed_score_probability: float | None = None

    def as_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "matchId": self.match_id,
            "model": self.model,
            "modelVersion": self.model_version,
            "probabilities": self.probabilities.as_dict(),
        }
        if self.competition_id is not None:
            payload["competitionId"] = self.competition_id
        if self.prediction_cutoff is not None:
            payload["predictionCutoff"] = self.prediction_cutoff.isoformat()
        if self.expected_goals is not None:
            payload["expectedGoals"] = self.expected_goals.as_dict()
        if self.markets is not None:
            payload["markets"] = self.markets.as_dict()
        if self.score_distribution is not None:
            payload["scoreDistribution"] = self.score_distribution.as_dict()
        if self.observed_score_probability is not None:
            payload["observedScoreProbability"] = self.observed_score_probability
        return payload


def validate_probability(value: float, *, name: str) -> float:
    if not math.isfinite(value):
        raise InvalidPredictionError(f"{name} is not finite")
    if value < -1e-12 or value > 1.0 + 1e-12:
        raise InvalidPredictionError(f"{name} is outside [0, 1]: {value}")
    if value < 0.0:
        return 0.0
    if value > 1.0:
        return 1.0
    return float(value)


def validate_outcome_probabilities(home_win: float, draw: float, away_win: float) -> OutcomeProbabilities:
    home = validate_probability(home_win, name="homeWin")
    draw = validate_probability(draw, name="draw")
    away = validate_probability(away_win, name="awayWin")
    total = home + draw + away
    if abs(total - 1.0) > PROBABILITY_SUM_TOLERANCE:
        raise InvalidPredictionError(f"home/draw/away probabilities sum to {total}")
    return OutcomeProbabilities(home, draw, away)


def validate_binary_pair(left: float, right: float, *, left_name: str, right_name: str) -> tuple[float, float]:
    left_value = validate_probability(left, name=left_name)
    right_value = validate_probability(right, name=right_name)
    total = left_value + right_value
    if abs(total - 1.0) > PROBABILITY_SUM_TOLERANCE:
        raise InvalidPredictionError(f"{left_name} and {right_name} sum to {total}")
    return left_value, right_value


def require_columns(frame: pd.DataFrame, columns: tuple[str, ...]) -> None:
    missing = [column for column in columns if column not in frame.columns]
    if missing:
        raise MissingFeatureError("required columns are missing: " + ", ".join(missing))


def require_finite_column(frame: pd.DataFrame, column: str) -> pd.Series:
    """Return a numeric column. Nulls stay missing and raise; they are not filled."""
    require_columns(frame, (column,))
    values = pd.to_numeric(frame[column], errors="coerce")
    missing = values.isna() | ~values.map(lambda item: math.isfinite(float(item)))
    if bool(missing.any()):
        identifiers = frame.loc[missing, "match_id"].astype(str).head(5).tolist() if "match_id" in frame.columns else []
        raise MissingFeatureError(
            f"{column} is null or non-finite for {int(missing.sum())} rows. "
            f"Missing values are not replaced with zero. Sample match ids: {identifiers}"
        )
    return values.astype(float)


def require_results(frame: pd.DataFrame) -> None:
    require_columns(frame, ("home_goals", "away_goals", "match_result"))
    if frame.empty:
        raise InsufficientDataError("no matches were provided")
    home = pd.to_numeric(frame["home_goals"], errors="coerce")
    away = pd.to_numeric(frame["away_goals"], errors="coerce")
    if home.isna().any() or away.isna().any():
        raise MissingFeatureError("goal totals contain nulls and are not replaced with zero")
    if (home < 0).any() or (away < 0).any() or (home % 1 != 0).any() or (away % 1 != 0).any():
        raise ModelError("goal totals must be non-negative integers")
    expected = [
        "H" if int(h) > int(a) else "A" if int(h) < int(a) else "D"
        for h, a in zip(home.tolist(), away.tolist(), strict=True)
    ]
    actual = frame["match_result"].astype(str).tolist()
    if actual != expected:
        raise ModelError("match_result does not match the goal totals")


class PredictionModel(ABC):
    """Fit on the rows it is given and predict without reading the target score."""

    name: str
    version: str

    @abstractmethod
    def fit(self, frame: pd.DataFrame) -> None:
        """Estimate parameters from ``frame`` only."""

    @abstractmethod
    def predict(self, frame: pd.DataFrame) -> list[MatchPrediction]:
        """Predict each row. Target columns are ignored when present."""

    @abstractmethod
    def parameters(self) -> dict[str, Any]:
        """JSON-compatible parameters. No executable payload."""

    @abstractmethod
    def metadata(self) -> dict[str, Any]:
        """Training context stored beside the parameters."""

    def ensure_fitted(self) -> None:
        if not self.parameters():
            raise ModelError(f"{self.name} has not been fitted")
