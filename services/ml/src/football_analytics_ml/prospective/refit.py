"""Plan a later production refit without replacing version 1.0.0.

Hyperparameters stay frozen. Exposed retrospective seasons may be included in
a future fit only as additional history, not as a tuning target. This module
does not train and does not change the active deployment.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PROTECTED_VERSION = "1.0.0"
EXPOSED_SEASONS = ("2024/2025", "2025/2026")


def build_refit_plan(config: dict[str, Any], *, deployment_dir: Path, now: datetime | None = None) -> dict[str, Any]:
    requested = str(config.get("refit_version") or "1.1.0")
    if requested == PROTECTED_VERSION:
        raise RuntimeError("Refusing to refit over version 1.0.0. Choose a new version.")
    deployment_path = deployment_dir / "deployment.json"
    if not deployment_path.is_file():
        raise FileNotFoundError("Frozen deployment 1.0.0 is required before a refit can be planned.")
    deployment = json.loads(deployment_path.read_text(encoding="utf-8"))
    if str(deployment.get("deployment_version")) != PROTECTED_VERSION:
        raise RuntimeError("The active prospective deployment is not version 1.0.0. Refusing to rewrite it.")
    for name in ("xgboost_c", "elo"):
        model_file = deployment_dir / name / PROTECTED_VERSION / "model.json"
        if not model_file.is_file():
            raise FileNotFoundError(f"Protected model file is missing: {model_file}")
    training = _season_range("2016/2017", "2025/2026")
    return {
        "kind": "production_refit_plan",
        "generated_at": (now or datetime.now(timezone.utc)).isoformat(),
        "executed": False,
        "deployed": False,
        "protected_version": PROTECTED_VERSION,
        "proposed_version": requested,
        "training_seasons": training,
        "hyperparameters_frozen": {
            "xgboost_c": config["xgboost_c"]["hyperparameters"],
            "elo": config["elo"]["hyperparameters"],
        },
        "do_not_tune_on": list(EXPOSED_SEASONS),
        "excluded_from_hyperparameter_search": list(EXPOSED_SEASONS) + ["2026/2027"],
        "information_cutoff": "A refit may use a season only after that season is complete. It must not use the match being predicted or rows published after the training cutoff.",
        "shadow_inference": {
            "enabled": False,
            "rule": "Shadow rows use their own model version and the clock time of creation. They are not backfilled as prospective rows for an earlier kickoff.",
        },
        "preserves": [
            "services/ml/artifacts/prospective/xgboost_c/1.0.0",
            "services/ml/artifacts/prospective/elo/1.0.0",
            "stored ProspectivePrediction probabilities",
        ],
        "notes": [
            "Running this command writes the plan only.",
            "Version 1.0.0 stays the deployed prospective model.",
            "Five prospective matches are not a reason to retune hyperparameters.",
        ],
    }


def assert_shadow_label(origin: str, version: str, created_at: datetime, now: datetime) -> None:
    if origin != "PROSPECTIVE":
        raise RuntimeError("A shadow row cannot be labeled as a retrospective prediction.")
    if version == PROTECTED_VERSION:
        raise RuntimeError("Shadow inference needs a version other than the protected deployment.")
    if created_at < now:
        raise RuntimeError("Shadow predictions cannot be backdated.")


def _season_range(start: str, end: str) -> list[str]:
    start_year = int(start.split("/")[0])
    end_year = int(end.split("/")[0])
    return [f"{year}/{year + 1}" for year in range(start_year, end_year + 1)]
