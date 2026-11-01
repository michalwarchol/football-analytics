"""Model names and per-competition bundles.

Goal and Elo models are fitted separately inside each competition. Team
strengths from one league are not reused in another. The historical baseline
already keeps league counts inside a single fit.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pandas as pd

from football_analytics_ml.models.base import (
    MatchPrediction,
    PredictionModel,
    UnknownCompetitionError,
    require_columns,
)
from football_analytics_ml.models.dixon_coles import DixonColesModel
from football_analytics_ml.models.elo_baseline import EloBaseline
from football_analytics_ml.models.historical_baseline import HistoricalBaseline
from football_analytics_ml.models.poisson import PoissonModel

MODEL_CLASSES: dict[str, type[PredictionModel]] = {
    HistoricalBaseline.name: HistoricalBaseline,
    EloBaseline.name: EloBaseline,
    PoissonModel.name: PoissonModel,
    DixonColesModel.name: DixonColesModel,
}


class CompetitionBundle:
    """One fitted model per competition, saved as a single artifact."""

    def __init__(self, name: str, version: str, factory: Callable[[], PredictionModel]) -> None:
        self.name = name
        self.version = version
        self._factory = factory
        self._models: dict[str, PredictionModel] = {}
        self._competition_names: dict[str, str] = {}

    def fit(self, frame: pd.DataFrame) -> None:
        require_columns(frame, ("competition_id",))
        names = (
            frame.groupby(frame["competition_id"].astype(str))["competition_name"].first().to_dict()
            if "competition_name" in frame.columns
            else {}
        )
        fitted: dict[str, PredictionModel] = {}
        for competition_id, group in frame.groupby(frame["competition_id"].astype(str), sort=True):
            model = self._factory()
            model.fit(group.reset_index(drop=True))
            fitted[str(competition_id)] = model
        self._models = fitted
        self._competition_names = {str(key): str(value) for key, value in names.items()}

    def predict(self, frame: pd.DataFrame, *, history: pd.DataFrame | None = None) -> list[MatchPrediction]:
        if not self._models:
            raise UnknownCompetitionError(f"{self.name} has not been fitted")
        require_columns(frame, ("competition_id", "match_id"))
        predictions: list[MatchPrediction] = []
        for competition_id, group in frame.groupby(frame["competition_id"].astype(str), sort=False):
            model = self._models.get(str(competition_id))
            if model is None:
                raise UnknownCompetitionError(f"{self.name} has no fit for competition {competition_id}")
            scoped_history = None
            if history is not None:
                scoped_history = history.loc[history["competition_id"].astype(str) == str(competition_id)]
            predictions.extend(model.predict(group.reset_index(drop=True), history=scoped_history))
        order = {match_id: position for position, match_id in enumerate(frame["match_id"].astype(str))}
        predictions.sort(key=lambda item: order[item.match_id])
        return predictions

    def parameters(self) -> dict[str, Any]:
        return {
            "competitions": {
                competition_id: model.parameters() for competition_id, model in self._models.items()
            }
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "model": self.name,
            "model_version": self.version,
            "competition_names": self._competition_names,
            "components": {
                competition_id: model.metadata() for competition_id, model in self._models.items()
            },
        }

    @classmethod
    def from_payload(cls, name: str, payload: dict[str, Any]) -> CompetitionBundle:
        model_cls = MODEL_CLASSES[name]
        bundle = cls(name, str(payload["model_version"]), model_cls)
        competitions = payload["parameters"]["competitions"]
        restored: dict[str, PredictionModel] = {}
        for competition_id, parameters in competitions.items():
            restored[str(competition_id)] = model_cls.from_parameters(parameters)  # type: ignore[attr-defined]
        bundle._models = restored
        bundle._competition_names = {
            str(key): str(value) for key, value in payload.get("metadata", {}).get("competition_names", {}).items()
        }
        return bundle
