"""Leakage-safe preprocessing for tree models.

The fit uses the rows it is given and no other rows. Identifiers and match
outcomes are never features. Missing numbers stay missing. A missingness
indicator is added only when the training missing rate is partial. Tree models
are not scaled.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.features.cross_registry import VARIANT_C_FEATURES
from football_analytics_ml.features.registry import FEATURE_NAMES, IDENTIFIER_COLUMNS, TARGET_COLUMNS
from football_analytics_ml.models.base import InsufficientDataError

ALLOWED_FEATURES: frozenset[str] = frozenset(FEATURE_NAMES) | frozenset(VARIANT_C_FEATURES)
FORBIDDEN_FEATURES: frozenset[str] = frozenset(IDENTIFIER_COLUMNS) | frozenset(TARGET_COLUMNS) | frozenset(
    {"home_goal_count", "away_goal_count", "full_time_home_goals", "full_time_away_goals"}
)
MISSING_INDICATOR_SUFFIX = "__is_missing"


class Preprocessor:
    def __init__(
        self,
        *,
        missing_indicator_min_rate: float = 0.01,
        missing_indicator_max_rate: float = 0.99,
        strict_registry: bool = True,
    ) -> None:
        self.missing_indicator_min_rate = missing_indicator_min_rate
        self.missing_indicator_max_rate = missing_indicator_max_rate
        self.strict_registry = strict_registry
        self.numeric_features_: list[str] = []
        self.categorical_features_: list[str] = []
        self.category_maps_: dict[str, list[str]] = {}
        self.missing_indicators_: list[str] = []
        self.dropped_columns_: list[str] = []
        self.output_columns_: list[str] = []

    def fit(self, frame: pd.DataFrame, candidates: list[str]) -> Preprocessor:
        self._check_candidates(candidates)
        dropped: list[str] = []
        numeric: list[str] = []
        categorical: list[str] = []
        for name in candidates:
            if name not in frame.columns:
                raise ValueError(f"feature column is missing from the training frame: {name}")
            series = frame[name]
            if _is_categorical(series):
                if int(series.nunique(dropna=False)) <= 1:
                    dropped.append(name)
                else:
                    categorical.append(name)
                continue
            values = pd.to_numeric(series, errors="coerce")
            if int(values.nunique(dropna=False)) <= 1:
                dropped.append(name)
            else:
                numeric.append(name)
        self.numeric_features_ = numeric
        self.categorical_features_ = categorical
        self.category_maps_ = {
            name: sorted(set(frame[name].dropna().astype(str))) for name in categorical
        }
        indicators: list[str] = []
        for name in numeric:
            rate = float(pd.to_numeric(frame[name], errors="coerce").isna().mean())
            if self.missing_indicator_min_rate <= rate <= self.missing_indicator_max_rate:
                indicators.append(name)
        for name in categorical:
            rate = float(frame[name].isna().mean())
            if self.missing_indicator_min_rate <= rate <= self.missing_indicator_max_rate:
                indicators.append(name)
        self.missing_indicators_ = indicators
        self.dropped_columns_ = dropped
        self.output_columns_ = [*numeric, *categorical, *[f"{name}{MISSING_INDICATOR_SUFFIX}" for name in indicators]]
        if not self.output_columns_:
            raise InsufficientDataError("preprocessing removed every candidate feature")
        return self

    def transform(self, frame: pd.DataFrame) -> pd.DataFrame:
        if not self.output_columns_:
            raise RuntimeError("preprocessor has not been fit")
        columns: dict[str, np.ndarray] = {}
        for name in self.numeric_features_:
            if name not in frame.columns:
                raise ValueError(f"feature column is missing: {name}")
            columns[name] = pd.to_numeric(frame[name], errors="coerce").to_numpy(dtype=float)
        for name in self.categorical_features_:
            if name not in frame.columns:
                raise ValueError(f"feature column is missing: {name}")
            columns[name] = _encode_categories(frame[name], self.category_maps_[name])
        output = pd.DataFrame(columns, index=np.arange(len(frame)))
        for name in self.missing_indicators_:
            if name in self.categorical_features_:
                missing = frame[name].isna().to_numpy(dtype=float)
            else:
                missing = pd.to_numeric(frame[name], errors="coerce").isna().to_numpy(dtype=float)
            output[f"{name}{MISSING_INDICATOR_SUFFIX}"] = missing
        ordered = output.loc[:, self.output_columns_].reset_index(drop=True)
        if ordered.shape[1] != len(self.output_columns_):
            raise RuntimeError("transformed columns do not match the fitted order")
        return ordered

    def to_dict(self) -> dict[str, Any]:
        return {
            "missing_indicator_min_rate": self.missing_indicator_min_rate,
            "missing_indicator_max_rate": self.missing_indicator_max_rate,
            "strict_registry": self.strict_registry,
            "numeric_features": list(self.numeric_features_),
            "categorical_features": list(self.categorical_features_),
            "category_maps": {key: list(value) for key, value in self.category_maps_.items()},
            "missing_indicators": list(self.missing_indicators_),
            "dropped_columns": list(self.dropped_columns_),
            "output_columns": list(self.output_columns_),
            "scaling": "none",
            "missing_value_policy": (
                "Numeric missing values stay NaN for native tree handling. "
                "They are not replaced with zero. A column receives a missingness "
                "indicator when its training missing rate is inside the configured band."
            ),
            "categorical_policy": (
                "Categories are sorted strings learned from the fit rows. "
                "An unseen category is encoded as -1. Null categories stay NaN."
            ),
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> Preprocessor:
        preprocessor = cls(
            missing_indicator_min_rate=float(payload["missing_indicator_min_rate"]),
            missing_indicator_max_rate=float(payload["missing_indicator_max_rate"]),
            strict_registry=bool(payload["strict_registry"]),
        )
        preprocessor.numeric_features_ = list(payload["numeric_features"])
        preprocessor.categorical_features_ = list(payload["categorical_features"])
        preprocessor.category_maps_ = {key: list(value) for key, value in payload["category_maps"].items()}
        preprocessor.missing_indicators_ = list(payload["missing_indicators"])
        preprocessor.dropped_columns_ = list(payload["dropped_columns"])
        preprocessor.output_columns_ = list(payload["output_columns"])
        return preprocessor

    def _check_candidates(self, candidates: list[str]) -> None:
        if len(candidates) != len(set(candidates)):
            raise ValueError("feature candidates contain a duplicate name")
        forbidden = [name for name in candidates if name in FORBIDDEN_FEATURES]
        if forbidden:
            raise ValueError("refusing outcome or identifier columns as features: " + ", ".join(forbidden))
        if self.strict_registry:
            outside = [name for name in candidates if name not in ALLOWED_FEATURES]
            if outside:
                raise ValueError("features are outside the versioned registry: " + ", ".join(outside))


def _is_categorical(series: pd.Series) -> bool:
    if isinstance(series.dtype, pd.CategoricalDtype) or pd.api.types.is_string_dtype(series) or pd.api.types.is_object_dtype(series):
        converted = pd.to_numeric(series, errors="coerce")
        original_missing = int(series.isna().sum())
        if int(converted.notna().sum()) and int(converted.isna().sum()) == original_missing:
            return False
        return True
    return False


def _encode_categories(series: pd.Series, categories: list[str]) -> np.ndarray:
    mapping = {category: float(index) for index, category in enumerate(categories)}
    encoded = np.empty(len(series), dtype=float)
    for position, value in enumerate(series.tolist()):
        if value is None or (isinstance(value, float) and np.isnan(value)) or pd.isna(value):
            encoded[position] = np.nan
        else:
            encoded[position] = mapping.get(str(value), -1.0)
    return encoded
