"""Feature-schema checks shared by training metadata and inference."""

from __future__ import annotations

import hashlib
import json
import math
from typing import Any

import pandas as pd

from football_analytics_ml.features.cross_registry import VARIANT_C_FEATURES
from football_analytics_ml.features.registry import FEATURE_NAMES


class FeatureSchemaError(ValueError):
    pass


def variant_c_columns() -> list[str]:
    return [*FEATURE_NAMES, *VARIANT_C_FEATURES]


def require_feature_columns(frame: pd.DataFrame, required: list[str]) -> None:
    missing = [name for name in required if name not in frame.columns]
    if missing:
        raise FeatureSchemaError("feature columns missing from the inference frame: " + ", ".join(missing))


def snapshot_payload(row: pd.Series, columns: list[str]) -> dict[str, Any]:
    payload: dict[str, Any] = {}
    for name in columns:
        value = row[name] if name in row.index else None
        payload[name] = _json_value(value)
    return payload


def fingerprint_payload(payload: dict[str, Any]) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(encoded.encode()).hexdigest()


def _json_value(value: object) -> object:
    if value is None:
        return None
    if isinstance(value, float) and math.isnan(value):
        return None
    try:
        if pd.isna(value):
            return None
    except TypeError:
        pass
    if hasattr(value, "item"):
        value = value.item()  # type: ignore[assignment]
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value
    return value
