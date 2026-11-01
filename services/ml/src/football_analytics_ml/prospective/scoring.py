"""Load frozen models and score one feature row."""

from __future__ import annotations

from pathlib import Path

import pandas as pd

from football_analytics_ml.advanced.artifacts import load_fitted_model
from football_analytics_ml.models.base import UnknownCompetitionError
from football_analytics_ml.models.serialization import load_model
from football_analytics_ml.prospective.schema import FeatureSchemaError, require_feature_columns


def score_xgboost(model_dir: Path, frame: pd.DataFrame) -> tuple[float, float, float]:
    model, _metadata = load_fitted_model(model_dir)
    required = [*model.preprocessor.numeric_features_, *model.preprocessor.categorical_features_]
    require_feature_columns(frame, required)
    matrix = model.predict_proba(frame)
    return float(matrix[0, 0]), float(matrix[0, 1]), float(matrix[0, 2])


def score_elo(model_file: Path, frame: pd.DataFrame) -> tuple[float, float, float]:
    bundle = load_model(model_file)
    try:
        predictions = bundle.predict(frame)  # type: ignore[attr-defined]
    except UnknownCompetitionError as error:
        raise FeatureSchemaError(str(error)) from error
    probabilities = predictions[0].probabilities
    return probabilities.home_win, probabilities.draw, probabilities.away_win


def xgboost_required_columns(model_dir: Path) -> list[str]:
    model, _metadata = load_fitted_model(model_dir)
    return [*model.preprocessor.numeric_features_, *model.preprocessor.categorical_features_]
