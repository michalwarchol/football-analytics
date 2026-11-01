"""Freeze the already trained XGBoost C and Elo artifacts.

This copy does not refit either model. A different fingerprint requires a new
deployment version. Phase 3 and Phase 4 artifact directories are not modified.
"""

from __future__ import annotations

import hashlib
import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from football_analytics_ml.cli.paths import ROOT

EXPOSED_SEASONS = ("2024/2025", "2025/2026")


def freeze_deployment(config: dict[str, Any], *, destination: Path, now: datetime | None = None) -> dict[str, Any]:
    version = str(config["deployment_version"])
    destination.mkdir(parents=True, exist_ok=True)
    _reject_protected(destination)
    target = destination / "deployment.json"
    source_fingerprints = {
        "xgboost_c": _sha256(ROOT / str(config["xgboost_c"]["source_dir"]) / "model.json"),
        "elo": _sha256(ROOT / str(config["elo"]["source_file"])),
    }
    if target.is_file():
        current = json.loads(target.read_text(encoding="utf-8"))
        stored = {
            name: str(body.get("source_artifact_fingerprint"))
            for name, body in current.get("models", {}).items()
        }
        if stored != source_fingerprints:
            raise RuntimeError(
                f"Deployment {version} already exists with a different fingerprint. "
                "Create a new deployment_version instead of replacing it."
            )
        return current
    frozen_at = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    xgboost = _freeze_xgboost(config, destination / "xgboost_c" / version)
    elo = _freeze_elo(config, destination / "elo" / version)
    manifest = {
        "deployment_version": version,
        "frozen_at": frozen_at.isoformat(),
        "retrained": False,
        "models": {"xgboost_c": xgboost, "elo": elo},
        "note": "Probabilities from these artifacts are not a claim that one model is superior.",
    }
    target.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def load_deployment(destination: Path) -> dict[str, Any]:
    path = destination / "deployment.json"
    if not path.is_file():
        raise FileNotFoundError(
            "No frozen prospective deployment was found. Run pnpm ml:prospective:freeze before predicting."
        )
    return json.loads(path.read_text(encoding="utf-8"))


def _freeze_xgboost(config: dict[str, Any], directory: Path) -> dict[str, Any]:
    source = ROOT / str(config["xgboost_c"]["source_dir"])
    metadata_path = source / "metadata.json"
    model_path = source / "model.json"
    if not metadata_path.is_file() or not model_path.is_file():
        raise FileNotFoundError(f"XGBoost C artifact is missing at {source}")
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    expected = config["xgboost_c"]
    _require_equal(list(metadata.get("training_period", [])), list(expected["training_period"]), "xgboost training period")
    _reject_exposed(list(metadata.get("training_period", [])), "xgboost training period")
    _require_params(metadata.get("hyperparameters", {}), expected["hyperparameters"], "xgboost")
    directory.mkdir(parents=True, exist_ok=True)
    shutil.copy2(model_path, directory / "model.json")
    shutil.copy2(metadata_path, directory / "metadata.json")
    return {
        "name": "xgboost_c",
        "version": str(metadata.get("model_version", config["deployment_version"])),
        "dataset_variant": "C",
        "feature_schema_version": str(metadata.get("feature_registry_version")),
        "training_period": metadata.get("training_period"),
        "hyperparameters": metadata.get("hyperparameters"),
        "artifact_fingerprint": _sha256(directory / "model.json"),
        "source_artifact_fingerprint": _sha256(model_path),
        "relative_dir": _display_path(directory),
    }


def _freeze_elo(config: dict[str, Any], directory: Path) -> dict[str, Any]:
    source = ROOT / str(config["elo"]["source_file"])
    if not source.is_file():
        raise FileNotFoundError(f"Elo artifact is missing at {source}")
    payload = json.loads(source.read_text(encoding="utf-8"))
    training = payload.get("metadata", {}).get("training_period", {})
    expected = config["elo"]
    _require_equal(list(training.get("refit_seasons", [])), list(expected["refit_seasons"]), "elo refit seasons")
    _require_equal(
        list(training.get("selection_train_seasons", [])),
        list(expected["selection_train_seasons"]),
        "elo selection seasons",
    )
    _reject_exposed(list(training.get("refit_seasons", [])), "elo refit seasons")
    selected = payload.get("metadata", {}).get("selected_parameters", {})
    _require_params(selected, expected["hyperparameters"], "elo")
    directory.mkdir(parents=True, exist_ok=True)
    shutil.copy2(source, directory / "model.json")
    return {
        "name": "elo",
        "version": str(payload.get("model_version", config["deployment_version"])),
        "dataset_variant": "elo",
        "feature_schema_version": str(payload.get("metadata", {}).get("feature_schema_version")),
        "training_period": training,
        "hyperparameters": selected,
        "artifact_fingerprint": _sha256(directory / "model.json"),
        "source_artifact_fingerprint": _sha256(source),
        "relative_dir": _display_path(directory),
    }


def _fingerprints(manifest: dict[str, Any]) -> dict[str, str]:
    models = manifest.get("models", {})
    return {name: str(body.get("artifact_fingerprint")) for name, body in models.items()}


def _require_equal(actual: list[str], expected: list[str], label: str) -> None:
    if actual != expected:
        raise RuntimeError(f"{label} does not match the frozen prospective configuration")


def _reject_exposed(seasons: list[str], label: str) -> None:
    found = [season for season in seasons if season in EXPOSED_SEASONS]
    if found:
        raise RuntimeError(f"{label} includes exposed seasons {found}. Refusing to freeze that artifact.")


def _require_params(actual: dict[str, Any], expected: dict[str, Any], label: str) -> None:
    for key, value in expected.items():
        if key not in actual:
            raise RuntimeError(f"{label} artifact is missing hyperparameter {key}")
        if isinstance(value, float):
            if abs(float(actual[key]) - value) > 1e-9:
                raise RuntimeError(f"{label} hyperparameter {key} does not match the frozen configuration")
        elif actual[key] != value:
            raise RuntimeError(f"{label} hyperparameter {key} does not match the frozen configuration")


def _display_path(path: Path) -> str:
    resolved = path.resolve()
    try:
        return str(resolved.relative_to(ROOT))
    except ValueError:
        return str(resolved)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    digest.update(path.read_bytes())
    return digest.hexdigest()


def _reject_protected(destination: Path) -> None:
    resolved = destination.resolve()
    artifacts = (ROOT / "services" / "ml" / "artifacts").resolve()
    if resolved == artifacts:
        raise RuntimeError("Refusing to write the deployment at the artifact root")
    if artifacts not in resolved.parents:
        return
    relative = resolved.relative_to(artifacts)
    if not relative.parts or relative.parts[0] != "prospective":
        raise RuntimeError(f"Refusing to write a prospective deployment into {resolved}")
