"""Versioned training configuration.

The JSON file is the record of which grids and season blocks were chosen
before the final test metrics were computed.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class TrainingConfig:
    config_version: str
    competitions: tuple[tuple[str, str], ...]
    cutoff_hours: float
    result_availability_delay_hours: float
    sensitivity_delay_hours: float | None
    dataset_dir: str
    sensitivity_dataset_dir: str | None
    rebuild_dataset: bool
    statistics_provider: str
    train_seasons: tuple[str, ...]
    validation_seasons: tuple[str, ...]
    test_seasons: tuple[str, ...]
    exclude_ongoing_seasons: bool
    walk_forward_enabled: bool
    walk_forward_min_train_seasons: int
    walk_forward_test_seasons: int
    random_seed: int
    artifact_dir: str
    minimum_segment_matches: int
    historical_smoothing_grid: tuple[float, ...]
    elo_regularization_grid: tuple[float, ...]
    tune_elo_rating_parameters: bool
    elo_k_grid: tuple[float, ...]
    elo_home_advantage_grid: tuple[float, ...]
    poisson_regularization_grid: tuple[float, ...]
    poisson_time_decay_grid: tuple[float, ...]
    dixon_coles_regularization_grid: tuple[float, ...]
    dixon_coles_time_decay_grid: tuple[float, ...]
    max_goals: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "config_version": self.config_version,
            "competitions": [{"name": name, "country": country} for name, country in self.competitions],
            "cutoff_hours": self.cutoff_hours,
            "result_availability_delay_hours": self.result_availability_delay_hours,
            "sensitivity_delay_hours": self.sensitivity_delay_hours,
            "train_seasons": list(self.train_seasons),
            "validation_seasons": list(self.validation_seasons),
            "test_seasons": list(self.test_seasons),
            "exclude_ongoing_seasons": self.exclude_ongoing_seasons,
            "walk_forward_enabled": self.walk_forward_enabled,
            "walk_forward_min_train_seasons": self.walk_forward_min_train_seasons,
            "walk_forward_test_seasons": self.walk_forward_test_seasons,
            "random_seed": self.random_seed,
            "minimum_segment_matches": self.minimum_segment_matches,
            "tune_elo_rating_parameters": self.tune_elo_rating_parameters,
            "max_goals": self.max_goals,
        }


def load_training_config(path: Path) -> TrainingConfig:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if payload.get("config_version") != "1.0.0":
        raise ValueError("model training config_version must be 1.0.0")
    competitions = tuple((item["name"], item["country"]) for item in payload["competitions"])
    dataset = payload["dataset"]
    split = payload["split"]
    walk = payload["walk_forward"]
    models = payload["models"]
    sensitivity = payload.get("sensitivity", {})
    return TrainingConfig(
        config_version=str(payload["config_version"]),
        competitions=competitions,
        cutoff_hours=float(dataset["cutoff_hours"]),
        result_availability_delay_hours=float(dataset["result_availability_delay_hours"]),
        sensitivity_delay_hours=(
            None if sensitivity.get("compare_result_delay_hours") is None else float(sensitivity["compare_result_delay_hours"])
        ),
        dataset_dir=str(dataset["output_dir"]),
        sensitivity_dataset_dir=None if sensitivity.get("output_dir") is None else str(sensitivity["output_dir"]),
        rebuild_dataset=bool(dataset.get("rebuild", False)),
        statistics_provider=str(dataset.get("statistics_provider", "footystats")),
        train_seasons=tuple(split["train_seasons"]),
        validation_seasons=tuple(split["validation_seasons"]),
        test_seasons=tuple(split["test_seasons"]),
        exclude_ongoing_seasons=bool(split.get("exclude_ongoing_seasons", True)),
        walk_forward_enabled=bool(walk.get("enabled", True)),
        walk_forward_min_train_seasons=int(walk["min_train_seasons"]),
        walk_forward_test_seasons=int(walk["test_seasons"]),
        random_seed=int(payload.get("random_seed", 42)),
        artifact_dir=str(payload["artifact_dir"]),
        minimum_segment_matches=int(payload.get("minimum_segment_matches", 80)),
        historical_smoothing_grid=tuple(float(value) for value in models["historical_baseline"]["smoothing_alpha_grid"]),
        elo_regularization_grid=tuple(float(value) for value in models["elo_baseline"]["regularization_c_grid"]),
        tune_elo_rating_parameters=bool(models["elo_baseline"].get("tune_rating_parameters", False)),
        elo_k_grid=tuple(float(value) for value in models["elo_baseline"].get("k_factor_grid", [])),
        elo_home_advantage_grid=tuple(float(value) for value in models["elo_baseline"].get("home_advantage_grid", [])),
        poisson_regularization_grid=tuple(float(value) for value in models["poisson"]["regularization_grid"]),
        poisson_time_decay_grid=tuple(float(value) for value in models["poisson"]["time_decay_per_year_grid"]),
        dixon_coles_regularization_grid=tuple(float(value) for value in models["dixon_coles"]["regularization_grid"]),
        dixon_coles_time_decay_grid=tuple(float(value) for value in models["dixon_coles"]["time_decay_per_year_grid"]),
        max_goals=int(models["poisson"].get("max_goals", 12)),
    )
