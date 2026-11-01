"""League-specific historical outcome frequencies.

Probabilities are the training frequencies of home wins, draws, and away wins,
with a symmetric Dirichlet prior. Each competition keeps its own counts. A
competition that was absent from training uses the pooled training frequencies.
Counts come only from the frame passed to ``fit``.
"""

from __future__ import annotations

from typing import Any

import pandas as pd

from football_analytics_ml.models.base import (
    InsufficientDataError,
    MatchPrediction,
    PredictionModel,
    require_columns,
    require_results,
    validate_outcome_probabilities,
)

HISTORICAL_BASELINE_VERSION = "1.0.0"


class HistoricalBaseline(PredictionModel):
    name = "historical_baseline"
    version = HISTORICAL_BASELINE_VERSION

    def __init__(self, smoothing_alpha: float = 1.0) -> None:
        if smoothing_alpha < 0:
            raise ValueError("smoothing_alpha must be zero or positive")
        self.smoothing_alpha = float(smoothing_alpha)
        self._league: dict[str, tuple[float, float, float]] = {}
        self._global: tuple[float, float, float] | None = None
        self._counts: dict[str, dict[str, int]] = {}
        self._training_matches = 0

    def fit(self, frame: pd.DataFrame) -> None:
        require_results(frame)
        require_columns(frame, ("competition_id",))
        alpha = self.smoothing_alpha
        grouped: dict[str, dict[str, int]] = {}
        pooled = {"H": 0, "D": 0, "A": 0}
        for competition_id, group in frame.groupby(frame["competition_id"].astype(str), sort=True):
            counts = _counts(group)
            grouped[str(competition_id)] = counts
            for label in pooled:
                pooled[label] += counts[label]
        self._counts = grouped
        self._league = {
            competition_id: _smooth(counts, alpha) for competition_id, counts in grouped.items()
        }
        self._global = _smooth(pooled, alpha)
        self._training_matches = int(len(frame))

    def predict(self, frame: pd.DataFrame, *, history: pd.DataFrame | None = None) -> list[MatchPrediction]:
        del history
        self.ensure_fitted()
        require_columns(frame, ("match_id", "competition_id"))
        if self._global is None:
            raise InsufficientDataError("historical baseline has no pooled probabilities")
        predictions: list[MatchPrediction] = []
        cutoffs = frame["prediction_cutoff"] if "prediction_cutoff" in frame.columns else [None] * len(frame)
        for match_id, competition_id, cutoff in zip(
            frame["match_id"].astype(str),
            frame["competition_id"].astype(str),
            cutoffs,
            strict=True,
        ):
            home, draw, away = self._league.get(competition_id, self._global)
            probabilities = validate_outcome_probabilities(home, draw, away)
            parsed_cutoff = None if cutoff is None or pd.isna(cutoff) else pd.Timestamp(cutoff).to_pydatetime()
            predictions.append(
                MatchPrediction(
                    match_id=match_id,
                    model=self.name,
                    model_version=self.version,
                    probabilities=probabilities,
                    prediction_cutoff=parsed_cutoff,
                    competition_id=competition_id,
                )
            )
        return predictions

    def parameters(self) -> dict[str, Any]:
        if self._global is None:
            return {}
        return {
            "smoothing_alpha": self.smoothing_alpha,
            "global_probabilities": {
                "homeWin": self._global[0],
                "draw": self._global[1],
                "awayWin": self._global[2],
            },
            "league_counts": self._counts,
            "league_probabilities": {
                competition_id: {"homeWin": probs[0], "draw": probs[1], "awayWin": probs[2]}
                for competition_id, probs in self._league.items()
            },
            "training_matches": self._training_matches,
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "model": self.name,
            "model_version": self.version,
            "description": "Smoothed historical home/draw/away frequencies by competition.",
            "uses_target_match_result": False,
            "features": [],
        }

    @classmethod
    def from_parameters(cls, parameters: dict[str, Any]) -> HistoricalBaseline:
        model = cls(smoothing_alpha=float(parameters["smoothing_alpha"]))
        model._training_matches = int(parameters["training_matches"])
        model._counts = {
            str(competition_id): {label: int(count) for label, count in counts.items()}
            for competition_id, counts in parameters["league_counts"].items()
        }
        global_probs = parameters["global_probabilities"]
        model._global = (float(global_probs["homeWin"]), float(global_probs["draw"]), float(global_probs["awayWin"]))
        model._league = {
            str(competition_id): (float(probs["homeWin"]), float(probs["draw"]), float(probs["awayWin"]))
            for competition_id, probs in parameters["league_probabilities"].items()
        }
        return model


def _counts(frame: pd.DataFrame) -> dict[str, int]:
    observed = frame["match_result"].astype(str).value_counts().to_dict()
    return {label: int(observed.get(label, 0)) for label in ("H", "D", "A")}


def _smooth(counts: dict[str, int], alpha: float) -> tuple[float, float, float]:
    total = sum(counts.values()) + 3.0 * alpha
    if total <= 0:
        raise InsufficientDataError("historical baseline has no outcomes and no smoothing")
    return (
        (counts["H"] + alpha) / total,
        (counts["D"] + alpha) / total,
        (counts["A"] + alpha) / total,
    )
