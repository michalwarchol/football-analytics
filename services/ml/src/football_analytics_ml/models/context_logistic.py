"""Regularized multinomial logistic model for cross-competition covariates.

The original Elo baseline is unchanged. This model can use league Elo together
with rest and congestion features. Coefficients are fit on the training rows
only. Missing covariates are not filled with zero.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression

from football_analytics_ml.models.base import (
    InsufficientDataError,
    MatchPrediction,
    MissingFeatureError,
    PredictionModel,
    require_columns,
    validate_outcome_probabilities,
)

CONTEXT_LOGISTIC_VERSION = "1.0.0"
_CLASS_ORDER = ("H", "D", "A")


class ContextLogisticModel(PredictionModel):
    name = "context_logistic"
    version = CONTEXT_LOGISTIC_VERSION

    def __init__(self, features: list[str], *, regularization_c: float = 1.0, random_seed: int = 42) -> None:
        if not features:
            raise ValueError("context logistic requires at least one feature")
        if regularization_c <= 0:
            raise ValueError("regularization_c must be positive")
        self.features = list(features)
        self.regularization_c = float(regularization_c)
        self.random_seed = int(random_seed)
        self._intercept: np.ndarray | None = None
        self._coefficients: np.ndarray | None = None
        self._mean: np.ndarray | None = None
        self._scale: np.ndarray | None = None
        self._training_matches = 0

    def fit(self, frame: pd.DataFrame) -> None:
        require_columns(frame, ("match_id", "match_result", *self.features))
        usable = frame.dropna(subset=self.features)
        if usable.empty:
            raise InsufficientDataError("context logistic has no complete training rows")
        labels = usable["match_result"].astype(str)
        if set(labels) != set(_CLASS_ORDER):
            raise InsufficientDataError("context logistic requires a home win, a draw, and an away win")
        values = usable[self.features].to_numpy(dtype=float)
        self._mean = values.mean(axis=0)
        scale = values.std(axis=0)
        scale[scale == 0] = 1.0
        self._scale = scale
        classifier = LogisticRegression(
            C=self.regularization_c,
            solver="lbfgs",
            max_iter=500,
            random_state=self.random_seed,
        )
        classifier.fit((values - self._mean) / self._scale, labels.to_numpy())
        class_index = [list(classifier.classes_).index(label) for label in _CLASS_ORDER]
        self._intercept = np.asarray(classifier.intercept_, dtype=float)[class_index]
        self._coefficients = np.asarray(classifier.coef_, dtype=float)[class_index]
        self._training_matches = int(len(usable))

    def predict(self, frame: pd.DataFrame, *, history: pd.DataFrame | None = None) -> list[MatchPrediction]:
        del history
        self.ensure_fitted()
        require_columns(frame, ("match_id", *self.features))
        if self._intercept is None or self._coefficients is None or self._mean is None or self._scale is None:
            raise InsufficientDataError("context logistic has not been fitted")
        predictions: list[MatchPrediction] = []
        for row in frame.itertuples(index=False):
            values = []
            for feature in self.features:
                value = getattr(row, feature)
                if value is None or (isinstance(value, float) and np.isnan(value)) or pd.isna(value):
                    raise MissingFeatureError(f"{feature} is missing for match {row.match_id}")
                values.append(float(value))
            scaled = (np.asarray(values, dtype=float) - self._mean) / self._scale
            logits = self._intercept + self._coefficients @ scaled
            probabilities = _softmax(logits)
            cutoff = getattr(row, "prediction_cutoff", None)
            competition_id = getattr(row, "competition_id", None)
            parsed_cutoff = None if cutoff is None or pd.isna(cutoff) else pd.Timestamp(cutoff).to_pydatetime()
            predictions.append(
                MatchPrediction(
                    match_id=str(row.match_id),
                    model=self.name,
                    model_version=self.version,
                    probabilities=validate_outcome_probabilities(*probabilities),
                    prediction_cutoff=parsed_cutoff,
                    competition_id=None if competition_id is None or pd.isna(competition_id) else str(competition_id),
                )
            )
        return predictions

    def parameters(self) -> dict[str, Any]:
        if self._intercept is None or self._coefficients is None or self._mean is None or self._scale is None:
            return {}
        return {
            "features": self.features,
            "regularization_c": self.regularization_c,
            "intercept": [float(value) for value in self._intercept],
            "coefficients": self._coefficients.tolist(),
            "mean": [float(value) for value in self._mean],
            "scale": [float(value) for value in self._scale],
            "training_matches": self._training_matches,
        }

    def metadata(self) -> dict[str, Any]:
        return {
            "model": self.name,
            "model_version": self.version,
            "description": "L2-regularized multinomial logistic regression on explicit covariates.",
            "features": self.features,
            "uses_target_match_result": False,
        }


def _softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits)
    exponential = np.exp(shifted)
    total = float(exponential.sum())
    if total <= 0 or not np.isfinite(total):
        raise InsufficientDataError("context logistic produced a non-finite probability")
    return exponential / total
