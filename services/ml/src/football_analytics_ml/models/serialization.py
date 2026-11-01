"""JSON artifacts for statistical models.

Artifacts contain parameters and metadata only. Loading reconstructs the model
through the known classes. Pickle and other executable payloads are rejected.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from football_analytics_ml.models.base import MODEL_FORMAT, MODEL_FORMAT_VERSION, ModelError, PredictionModel
from football_analytics_ml.models.registry import MODEL_CLASSES, CompetitionBundle

_FORBIDDEN_KEYS = {"__reduce__", "pickle", "executable", "code"}


def save_model(model: PredictionModel | CompetitionBundle, metadata: dict[str, Any], path: Path) -> None:
    payload = {
        "format": MODEL_FORMAT,
        "format_version": MODEL_FORMAT_VERSION,
        "model_name": model.name,
        "model_version": model.version,
        "parameters": model.parameters(),
        "metadata": {**model.metadata(), **metadata},
    }
    _reject_untrusted(payload)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def load_model(path: Path) -> PredictionModel | CompetitionBundle:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ModelError("model artifact must be a JSON object")
    _reject_untrusted(payload)
    if payload.get("format") != MODEL_FORMAT or payload.get("format_version") != MODEL_FORMAT_VERSION:
        raise ModelError("model artifact format is not supported")
    name = payload.get("model_name")
    if name not in MODEL_CLASSES:
        raise ModelError(f"unknown model: {name}")
    parameters = payload.get("parameters")
    if not isinstance(parameters, dict):
        raise ModelError("model artifact is missing parameters")
    if "competitions" in parameters and name != "historical_baseline":
        return CompetitionBundle.from_payload(str(name), payload)
    model_cls = MODEL_CLASSES[str(name)]
    return model_cls.from_parameters(parameters)  # type: ignore[attr-defined]


def _reject_untrusted(value: object) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key) in _FORBIDDEN_KEYS or str(key).startswith("__"):
                raise ModelError("model artifact contains an untrusted key")
            _reject_untrusted(item)
    elif isinstance(value, list):
        for item in value:
            _reject_untrusted(item)
    elif isinstance(value, str) and value.startswith(("pickle:", "b64:")):
        raise ModelError("model artifact contains an untrusted payload")
