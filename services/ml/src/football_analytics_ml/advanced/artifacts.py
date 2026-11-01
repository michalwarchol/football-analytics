"""Save and load booster artifacts from a local directory.

Phase 3 model directories are refused. Models are library text files plus JSON
metadata, not pickled callables.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import lightgbm as lgb
import numpy as np
import xgboost as xgb

from football_analytics_ml.advanced.boosting import FittedBooster
from football_analytics_ml.advanced.jsonutil import json_ready
from football_analytics_ml.advanced.preprocessing import Preprocessor
from football_analytics_ml.cli.paths import ML_ROOT

PROTECTED_DIRECTORIES = (
    "models",
    "reports",
    "predictions",
    "cross-competition",
    "audit",
)


def assert_output_directory(path: Path) -> Path:
    resolved = path.resolve()
    artifacts = (ML_ROOT / "artifacts").resolve()
    if resolved == artifacts:
        raise RuntimeError("Phase 4 artifacts must not be written at the Phase 3 artifact root")
    protected = [artifacts / name for name in PROTECTED_DIRECTORIES]
    if any(resolved == item or item in resolved.parents for item in protected):
        raise RuntimeError(f"refusing to write Phase 4 output into a Phase 3 artifact path: {resolved}")
    return resolved


def save_fitted_model(model: FittedBooster, directory: Path, metadata: dict[str, Any]) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    if model.algorithm == "xgboost":
        model_path = directory / "model.json"
        model.booster.save_model(model_path)
    elif model.algorithm == "lightgbm":
        model_path = directory / "model.txt"
        model.booster.save_model(str(model_path))
    else:
        raise ValueError(f"unknown algorithm {model.algorithm}")
    payload = dict(metadata)
    payload["preprocessing"] = model.preprocessor.to_dict()
    payload["parameters"] = model.parameters
    payload["trees"] = model.trees
    payload["algorithm"] = model.algorithm
    payload["probability_label"] = model.probability_label
    payload["model_file"] = model_path.name
    (directory / "metadata.json").write_text(json.dumps(json_ready(payload), indent=2) + "\n", encoding="utf-8")
    return directory


def load_fitted_model(directory: Path) -> tuple[FittedBooster, dict[str, Any]]:
    if not directory.is_dir():
        raise FileNotFoundError(directory)
    metadata_path = directory / "metadata.json"
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    preprocessor = Preprocessor.from_dict(metadata["preprocessing"])
    algorithm = str(metadata["algorithm"])
    if algorithm == "xgboost":
        booster = xgb.Booster()
        booster.load_model(str(directory / metadata["model_file"]))
    elif algorithm == "lightgbm":
        booster = lgb.Booster(model_file=str(directory / metadata["model_file"]))
    else:
        raise ValueError(f"unknown algorithm {algorithm}")
    model = FittedBooster(
        algorithm=algorithm,
        booster=booster,
        preprocessor=preprocessor,
        parameters=dict(metadata["parameters"]),
        trees=int(metadata["trees"]),
        probability_label=str(metadata["probability_label"]),
    )
    return model, metadata


def predictions_match(left: np.ndarray, right: np.ndarray, *, tolerance: float = 1e-6) -> bool:
    if left.shape != right.shape:
        return False
    return bool(np.max(np.abs(left - right)) <= tolerance)
