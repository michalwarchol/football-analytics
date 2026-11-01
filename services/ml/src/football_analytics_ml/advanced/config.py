"""Versioned Phase 4 training configuration.

Season lists are checked against the published protocol. Exposed seasons cannot
be moved into training or development validation by editing this file alone.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from football_analytics_ml.evaluation.protocol import (
    DEVELOPMENT_VALIDATION_SEASONS,
    EXPOSED_EVALUATION_SEASONS,
    HISTORICAL_TRAINING_SEASONS,
)


@dataclass(frozen=True)
class AdvancedConfig:
    config_version: str
    dataset_dir: str
    artifact_dir: str
    random_seed: int
    n_jobs: int
    early_stopping_rounds: int
    minimum_segment_matches: int
    missing_indicator_min_rate: float
    missing_indicator_max_rate: float
    walk_forward_min_train_seasons: int
    bootstrap_resamples: int
    permutation_repeats: int
    train_seasons: tuple[str, ...]
    validation_seasons: tuple[str, ...]
    exposed_seasons: tuple[str, ...]
    xgboost_grid: tuple[dict[str, float | int], ...]
    lightgbm_grid: tuple[dict[str, float | int], ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "config_version": self.config_version,
            "dataset_dir": self.dataset_dir,
            "artifact_dir": self.artifact_dir,
            "random_seed": self.random_seed,
            "n_jobs": self.n_jobs,
            "early_stopping_rounds": self.early_stopping_rounds,
            "minimum_segment_matches": self.minimum_segment_matches,
            "missing_indicator_min_rate": self.missing_indicator_min_rate,
            "missing_indicator_max_rate": self.missing_indicator_max_rate,
            "walk_forward_min_train_seasons": self.walk_forward_min_train_seasons,
            "bootstrap_resamples": self.bootstrap_resamples,
            "permutation_repeats": self.permutation_repeats,
            "train_seasons": list(self.train_seasons),
            "validation_seasons": list(self.validation_seasons),
            "exposed_seasons": list(self.exposed_seasons),
            "xgboost_grid": [dict(item) for item in self.xgboost_grid],
            "lightgbm_grid": [dict(item) for item in self.lightgbm_grid],
            "hyperparameter_search": "deterministic_grid",
            "optuna": False,
            "exposed_seasons_used_for_selection": False,
        }


def load_advanced_config(path: Path) -> AdvancedConfig:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if payload.get("config_version") != "1.0.0":
        raise ValueError("advanced ML config_version must be 1.0.0")
    train = tuple(str(item) for item in payload["train_seasons"])
    validation = tuple(str(item) for item in payload["validation_seasons"])
    exposed = tuple(str(item) for item in payload["exposed_seasons"])
    if train != HISTORICAL_TRAINING_SEASONS:
        raise ValueError("train_seasons must stay on the published historical training block")
    if validation != DEVELOPMENT_VALIDATION_SEASONS:
        raise ValueError("validation_seasons must stay on the published development season")
    if exposed != EXPOSED_EVALUATION_SEASONS:
        raise ValueError("exposed_seasons must stay on 2024/2025 and 2025/2026")
    if set(train) & set(validation) or set(train) & set(exposed) or set(validation) & set(exposed):
        raise ValueError("a season is assigned to more than one Phase 4 role")
    min_train = int(payload["walk_forward_min_train_seasons"])
    if min_train < 4:
        raise ValueError("walk_forward_min_train_seasons must be at least 4")
    return AdvancedConfig(
        config_version=str(payload["config_version"]),
        dataset_dir=str(payload["dataset_dir"]),
        artifact_dir=str(payload["artifact_dir"]),
        random_seed=int(payload["random_seed"]),
        n_jobs=int(payload["n_jobs"]),
        early_stopping_rounds=int(payload["early_stopping_rounds"]),
        minimum_segment_matches=int(payload["minimum_segment_matches"]),
        missing_indicator_min_rate=float(payload["missing_indicator_min_rate"]),
        missing_indicator_max_rate=float(payload["missing_indicator_max_rate"]),
        walk_forward_min_train_seasons=min_train,
        bootstrap_resamples=int(payload["bootstrap_resamples"]),
        permutation_repeats=int(payload["permutation_repeats"]),
        train_seasons=train,
        validation_seasons=validation,
        exposed_seasons=exposed,
        xgboost_grid=tuple(_candidate("xgboost", item) for item in payload["xgboost_grid"]),
        lightgbm_grid=tuple(_candidate("lightgbm", item) for item in payload["lightgbm_grid"]),
    )


def _candidate(algorithm: str, payload: dict[str, Any]) -> dict[str, float | int]:
    shared = ("learning_rate", "max_depth", "subsample", "colsample_bytree", "reg_lambda", "reg_alpha", "n_estimators")
    for key in shared:
        if key not in payload:
            raise ValueError(f"{algorithm} candidate is missing {key}")
    if algorithm == "xgboost" and "min_child_weight" not in payload:
        raise ValueError("xgboost candidate is missing min_child_weight")
    if algorithm == "lightgbm" and ("num_leaves" not in payload or "min_child_samples" not in payload):
        raise ValueError("lightgbm candidate is missing num_leaves or min_child_samples")
    if float(payload["learning_rate"]) <= 0 or int(payload["n_estimators"]) < 1:
        raise ValueError("learning_rate and n_estimators must be positive")
    if not 0 < float(payload["subsample"]) <= 1 or not 0 < float(payload["colsample_bytree"]) <= 1:
        raise ValueError("subsample and colsample_bytree must lie in (0, 1]")
    return {key: payload[key] for key in payload}
