"""Production refit for shadow candidates.

Version 1.0.0 is never overwritten. Exposed seasons may be used as extra
history. They are not a tuning set and they are not reported as independent
validation of the new fit.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd

from football_analytics_ml.advanced.artifacts import load_fitted_model, predictions_match, save_fitted_model
from football_analytics_ml.advanced.boosting import fit_booster
from football_analytics_ml.advanced.datasets import feature_columns_for_variant
from football_analytics_ml.advanced.jsonutil import json_ready
from football_analytics_ml.features.registry import DATASET_VERSION, FEATURE_SCHEMA_VERSION
from football_analytics_ml.models.elo_baseline import EloBaseline
from football_analytics_ml.models.registry import CompetitionBundle
from football_analytics_ml.models.serialization import load_model, save_model
from football_analytics_ml.prospective.refit import PROTECTED_VERSION, build_refit_plan
from football_analytics_ml.prospective.schema import fingerprint_payload

TRAINING_SEASONS = [f"{year}/{year + 1}" for year in range(2016, 2026)]
EXCLUDED_SEASON = "2026/2027"
CLASS_ORDER = ("H", "D", "A")


def select_refit_rows(frame: pd.DataFrame) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Keep finished league rows from 2016/2017 through 2025/2026."""
    required = {
        "match_id",
        "season_name",
        "competition_id",
        "competition_name",
        "home_team_id",
        "away_team_id",
        "match_result",
        "home_goals",
        "away_goals",
        "kickoff_time",
        "prediction_cutoff",
        "elo_difference",
    }
    missing = sorted(required - set(frame.columns))
    if missing:
        raise ValueError("training frame is missing columns: " + ", ".join(missing))
    audit: dict[str, Any] = {
        "source_rows": int(len(frame)),
        "excluded_2026_2027": int((frame["season_name"].astype(str) == EXCLUDED_SEASON).sum()),
        "excluded_other_season": 0,
        "excluded_label": 0,
        "excluded_goals": 0,
        "excluded_duplicate": 0,
    }
    season = frame["season_name"].astype(str)
    eligible_season = frame.loc[season.isin(TRAINING_SEASONS)].copy()
    audit["excluded_other_season"] = int((~season.isin([*TRAINING_SEASONS, EXCLUDED_SEASON])).sum())
    if (eligible_season["season_name"].astype(str) == EXCLUDED_SEASON).any():
        raise RuntimeError("2026/2027 entered the refit training frame")
    labels = eligible_season["match_result"].astype(str)
    valid_label = labels.isin(CLASS_ORDER)
    audit["excluded_label"] = int((~valid_label).sum())
    goals = eligible_season[["home_goals", "away_goals"]]
    valid_goals = goals.notna().all(axis=1) & (goals.astype(float) >= 0).all(axis=1)
    audit["excluded_goals"] = int((valid_label & ~valid_goals).sum())
    kept = eligible_season.loc[valid_label & valid_goals].copy()
    duplicate_mask = kept["match_id"].astype(str).duplicated(keep=False)
    audit["excluded_duplicate"] = int(duplicate_mask.sum())
    kept = kept.loc[~duplicate_mask].copy()
    kickoff = pd.to_datetime(kept["kickoff_time"], utc=True)
    cutoff = pd.to_datetime(kept["prediction_cutoff"], utc=True)
    if bool((cutoff >= kickoff).any()):
        raise RuntimeError("A training row has a feature cutoff at or after its kickoff.")
    kept = kept.assign(_kickoff=kickoff, _cutoff=cutoff)
    kept = kept.sort_values(["_kickoff", "match_id"], kind="mergesort").drop(columns=["_kickoff", "_cutoff"])
    kept = kept.reset_index(drop=True)
    audit["training_rows"] = int(len(kept))
    audit["training_seasons"] = TRAINING_SEASONS
    audit["season_counts"] = {name: int((kept["season_name"].astype(str) == name).sum()) for name in TRAINING_SEASONS}
    audit["match_ids_fingerprint"] = fingerprint_payload({str(match_id): True for match_id in kept["match_id"].astype(str)})
    audit["point_in_time"] = "prediction_cutoff is strictly before kickoff on every kept row"
    return kept, audit


def frozen_xgboost_parameters(config: dict[str, Any]) -> dict[str, Any]:
    """Return the approved tree settings. Exposed seasons are not a search set."""
    raw = dict(config["xgboost_c"]["hyperparameters"])
    trees = int(raw["n_estimators"])
    if trees != 101:
        raise RuntimeError("Refusing to refit XGBoost with a tree count other than the frozen 101.")
    required = {
        "learning_rate": 0.05,
        "max_depth": 2,
        "min_child_weight": 40,
        "subsample": 0.9,
        "colsample_bytree": 0.9,
        "reg_lambda": 2.0,
        "reg_alpha": 0.1,
    }
    for key, value in required.items():
        if key not in raw or abs(float(raw[key]) - value) > 1e-9:
            raise RuntimeError(f"Refusing to change frozen XGBoost hyperparameter {key}.")
    return {
        "learning_rate": float(raw["learning_rate"]),
        "max_depth": int(raw["max_depth"]),
        "min_child_weight": float(raw["min_child_weight"]),
        "subsample": float(raw["subsample"]),
        "colsample_bytree": float(raw["colsample_bytree"]),
        "reg_lambda": float(raw["reg_lambda"]),
        "reg_alpha": float(raw["reg_alpha"]),
        "n_estimators": trees,
    }


def execute_production_refit(
    config: dict[str, Any],
    *,
    deployment_dir: Path,
    dataset_path: Path,
    metadata_path: Path,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Train shadow artifacts. Does not call a provider and does not promote them."""
    plan = build_refit_plan(config, deployment_dir=deployment_dir, now=now)
    version = str(plan["proposed_version"])
    if version == PROTECTED_VERSION:
        raise RuntimeError("Refusing to write version 1.0.0.")
    protected = {
        "xgboost_c": _sha256(deployment_dir / "xgboost_c" / PROTECTED_VERSION / "model.json"),
        "elo": _sha256(deployment_dir / "elo" / PROTECTED_VERSION / "model.json"),
    }
    if not dataset_path.is_file():
        raise FileNotFoundError(f"Dataset C is not available at {dataset_path}")
    dataset_metadata = json.loads(metadata_path.read_text(encoding="utf-8")) if metadata_path.is_file() else {}
    frame = pd.read_parquet(dataset_path)
    training, audit = select_refit_rows(frame)
    if audit["excluded_2026_2027"] and EXCLUDED_SEASON in set(training["season_name"].astype(str)):
        raise RuntimeError("2026/2027 was not excluded")
    trained_at = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    xgboost_dir = deployment_dir / "xgboost_c" / version
    elo_path = deployment_dir / "elo" / version / "model.json"
    _refuse_protected_destination(xgboost_dir, deployment_dir)
    _refuse_protected_destination(elo_path.parent, deployment_dir)
    xgboost_report = _fit_xgboost(training, config, dataset_metadata, xgboost_dir, trained_at, version)
    elo_report = _fit_elo(training, config, dataset_metadata, elo_path, trained_at, version)
    after = {
        "xgboost_c": _sha256(deployment_dir / "xgboost_c" / PROTECTED_VERSION / "model.json"),
        "elo": _sha256(deployment_dir / "elo" / PROTECTED_VERSION / "model.json"),
    }
    if after != protected:
        raise RuntimeError("Version 1.0.0 changed during the refit. The new artifacts must not replace it.")
    report = {
        "kind": "production_refit",
        "generated_at": trained_at.isoformat(),
        "executed": True,
        "deployed": False,
        "promoted": False,
        "shadow_enabled": False,
        "provider_called": False,
        "automatic_promotion": False,
        "protected_version": PROTECTED_VERSION,
        "proposed_version": version,
        "protected_fingerprints_unchanged": True,
        "training_seasons": TRAINING_SEASONS,
        "excluded_season": EXCLUDED_SEASON,
        "dataset_audit": audit,
        "dataset_fingerprint": dataset_metadata.get("fingerprint"),
        "feature_schema_version": FEATURE_SCHEMA_VERSION,
        "independent_historical_evaluation": None,
        "independent_historical_evaluation_status": "unavailable",
        "warnings": [
            "2024/2025 and 2025/2026 were already exposed. They are extra training history, not independent validation.",
            "No hyperparameter search was run.",
            "The new versions are shadow candidates. Version 1.0.0 remains the primary model.",
            "In-sample fit quality is not reported as evidence that the refit is better.",
        ],
        "xgboost_c": xgboost_report,
        "elo": elo_report,
        "plan": {key: value for key, value in plan.items() if key != "notes"},
    }
    return json.loads(json.dumps(json_ready(report)))


def _fit_xgboost(
    training: pd.DataFrame,
    config: dict[str, Any],
    dataset_metadata: dict[str, Any],
    directory: Path,
    trained_at: datetime,
    version: str,
) -> dict[str, Any]:
    parameters = frozen_xgboost_parameters(config)
    columns = feature_columns_for_variant("C")
    missing = [name for name in columns if name not in training.columns]
    if missing:
        raise ValueError("Dataset C is missing feature columns: " + ", ".join(missing))
    model = fit_booster(
        "xgboost",
        training,
        columns,
        parameters,
        seed=42,
        n_jobs=4,
        trees=int(parameters["n_estimators"]),
        early_stopping_frame=None,
        missing_indicator_min_rate=0.01,
        missing_indicator_max_rate=0.99,
    )
    if model.trees != 101:
        raise RuntimeError(f"XGBoost refit used {model.trees} trees instead of the frozen 101.")
    metadata = {
        "model_name": "xgboost_C",
        "model_version": version,
        "dataset_variant": "C",
        "dataset_fingerprint": dataset_metadata.get("fingerprint"),
        "feature_registry_version": FEATURE_SCHEMA_VERSION,
        "feature_set": dataset_metadata.get("feature_set"),
        "dataset_version": DATASET_VERSION,
        "training_period": list(TRAINING_SEASONS),
        "validation_period": [],
        "exposed_retrospective_period": ["2024/2025", "2025/2026"],
        "exposed_seasons_role": "additional_training_history",
        "class_order": list(CLASS_ORDER),
        "hyperparameters": {**model.parameters, "n_estimators_cap": int(config["xgboost_c"]["hyperparameters"]["n_estimators_cap"])},
        "hyperparameter_search": False,
        "early_stopping": False,
        "random_seed": 42,
        "library_versions": _library_versions(),
        "trained_at": trained_at.isoformat(),
        "training_rows": int(len(training)),
        "device": "cpu",
        "scaling": "none",
        "prediction_role": "SHADOW",
        "replaces_version": None,
        "independent_validation_metrics": None,
    }
    save_fitted_model(model, directory, metadata)
    reloaded, stored = load_fitted_model(directory)
    sample = training.iloc[:: max(len(training) // 25, 1)].head(25)
    original = model.predict_proba(sample)
    restored = reloaded.predict_proba(sample)
    if not predictions_match(original, restored, tolerance=1e-6):
        raise RuntimeError("Reloaded XGBoost probabilities do not match the fitted model.")
    if list(stored["preprocessing"]["numeric_features"]) != model.preprocessor.numeric_features_:
        raise RuntimeError("Reloaded XGBoost feature order does not match the fit.")
    model_path = directory / "model.json"
    return {
        "version": version,
        "role": "SHADOW",
        "path": str(model_path),
        "metadata_path": str(directory / "metadata.json"),
        "artifact_fingerprint": _sha256(model_path),
        "metadata_fingerprint": _sha256(directory / "metadata.json"),
        "training_rows": int(len(training)),
        "training_seasons": list(TRAINING_SEASONS),
        "trees": model.trees,
        "hyperparameters": metadata["hyperparameters"],
        "feature_schema_fingerprint": fingerprint_payload({"columns": model.preprocessor.output_columns_}),
        "class_order": list(CLASS_ORDER),
        "reproduction_max_abs_diff": float(abs(original - restored).max()),
        "early_stopping": False,
        "library_versions": metadata["library_versions"],
        "trained_at": trained_at.isoformat(),
    }


def _fit_elo(
    training: pd.DataFrame,
    config: dict[str, Any],
    dataset_metadata: dict[str, Any],
    path: Path,
    trained_at: datetime,
    version: str,
) -> dict[str, Any]:
    hyperparameters = config["elo"]["hyperparameters"]
    if abs(float(hyperparameters["regularization_c"]) - 10.0) > 1e-9:
        raise RuntimeError("Refusing to change Elo regularization.")
    if abs(float(hyperparameters["elo_k_factor"]) - 20.0) > 1e-9:
        raise RuntimeError("Refusing to change the Elo K-factor.")
    if abs(float(hyperparameters["elo_home_advantage"]) - 100.0) > 1e-9:
        raise RuntimeError("Refusing to change Elo home advantage.")

    def factory() -> EloBaseline:
        model = EloBaseline(
            regularization_c=10.0,
            random_seed=42,
            elo_k_factor=20.0,
            elo_home_advantage=100.0,
            elo_initial_rating=1500.0,
            elo_offseason_regression=0.0,
            result_availability_delay_hours=3.0,
            dataset_elo_k_factor=20.0,
            dataset_elo_home_advantage=100.0,
        )
        model.version = version
        return model

    bundle = CompetitionBundle("elo_baseline", version, factory)
    bundle.fit(training)
    for model in bundle._models.values():
        model.version = version
        if model.parameters().get("feature_source") != "dataset_column":
            raise RuntimeError("Elo refit left the stored point-in-time elo_difference column.")
    save_model(
        bundle,
        {
            "model_version": version,
            "dataset_variant": "elo",
            "dataset_fingerprint": dataset_metadata.get("fingerprint"),
            "feature_schema_version": FEATURE_SCHEMA_VERSION,
            "dataset_version": DATASET_VERSION,
            "training_period": {
                "refit_seasons": list(TRAINING_SEASONS),
                "selection_train_seasons": list(config["elo"]["selection_train_seasons"]),
                "excluded_from_hyperparameter_search": ["2024/2025", "2025/2026", EXCLUDED_SEASON],
                "independent_validation_seasons": [],
            },
            "selected_parameters": {
                "regularization_c": 10.0,
                "elo_k_factor": 20.0,
                "elo_home_advantage": 100.0,
            },
            "rating_policy": {
                "initial_rating": 1500.0,
                "offseason_regression": 0.0,
                "historical_fit": "Logistic coefficients use the dataset elo_difference, which only includes results available before each row cutoff.",
                "current_season_updates": "Live inference recomputes elo_difference from results whose availability is strictly before the prediction cutoff, including the current season.",
                "prediction_time_state": "The target match result is not applied. A team with no prior result stays at the initial rating.",
                "promoted_relegated_returning_teams": "Identity is the stored team id. A team with no prior eligible result starts at 1500. Ratings are not copied across team ids.",
            },
            "teams_observed": int(pd.unique(pd.concat([training["home_team_id"], training["away_team_id"]], ignore_index=True)).size),
            "training_rows": int(len(training)),
            "random_seed": 42,
            "trained_at": trained_at.isoformat(),
            "software": _library_versions(),
            "prediction_role": "SHADOW",
            "hyperparameter_search": False,
            "independent_validation_metrics": None,
            "result_availability_delay_hours": 3.0,
            "availability_is_assumed": True,
        },
        path,
    )
    restored = load_model(path)
    sample = training.iloc[:: max(len(training) // 25, 1)].head(25)
    original = bundle.predict(sample)
    replayed = restored.predict(sample)
    differences = [
        max(
            abs(left.probabilities.home_win - right.probabilities.home_win),
            abs(left.probabilities.draw - right.probabilities.draw),
            abs(left.probabilities.away_win - right.probabilities.away_win),
        )
        for left, right in zip(original, replayed, strict=True)
    ]
    if max(differences, default=0.0) > 1e-8:
        raise RuntimeError("Reloaded Elo probabilities do not match the fitted model.")
    return {
        "version": version,
        "role": "SHADOW",
        "path": str(path),
        "artifact_fingerprint": _sha256(path),
        "training_rows": int(len(training)),
        "training_seasons": list(TRAINING_SEASONS),
        "competitions": sorted(bundle._competition_names.values()),
        "hyperparameters": {
            "regularization_c": 10.0,
            "elo_k_factor": 20.0,
            "elo_home_advantage": 100.0,
        },
        "class_order": list(CLASS_ORDER),
        "reproduction_max_abs_diff": max(differences, default=0.0),
        "initial_rating": 1500.0,
        "trained_at": trained_at.isoformat(),
    }


def _refuse_protected_destination(path: Path, deployment_dir: Path) -> None:
    resolved = path.resolve()
    for name in ("xgboost_c", "elo"):
        protected = (deployment_dir / name / PROTECTED_VERSION).resolve()
        if resolved == protected or protected in resolved.parents:
            raise RuntimeError(f"Refusing to write inside protected version {PROTECTED_VERSION}.")


def describe_saved_model(deployment_dir: Path, name: str, version: str) -> dict[str, Any]:
    """Read one saved version without changing it."""
    directory = deployment_dir / name / version
    model_file = directory / "model.json"
    if not model_file.is_file():
        raise FileNotFoundError(f"Model artifact is missing: {model_file}")
    fingerprint = _sha256(model_file)
    if name == "xgboost_c":
        metadata = json.loads((directory / "metadata.json").read_text(encoding="utf-8"))
        return {
            "name": "xgboost_c",
            "version": version,
            "dataset_variant": "C",
            "feature_schema_version": str(metadata.get("feature_registry_version") or FEATURE_SCHEMA_VERSION),
            "training_period": metadata.get("training_period"),
            "hyperparameters": metadata.get("hyperparameters") or metadata.get("parameters"),
            "artifact_fingerprint": fingerprint,
            "source_artifact_fingerprint": fingerprint,
            "relative_dir": str(directory),
        }
    payload = json.loads(model_file.read_text(encoding="utf-8"))
    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    return {
        "name": "elo",
        "version": version,
        "dataset_variant": "elo",
        "feature_schema_version": str(metadata.get("feature_schema_version") or FEATURE_SCHEMA_VERSION),
        "training_period": metadata.get("training_period"),
        "hyperparameters": metadata.get("selected_parameters") or {},
        "artifact_fingerprint": fingerprint,
        "source_artifact_fingerprint": fingerprint,
        "relative_dir": str(directory),
    }


def _library_versions() -> dict[str, str]:
    import numpy
    import pandas
    import scipy
    import sklearn
    import xgboost

    return {
        "xgboost": xgboost.__version__,
        "scikit_learn": sklearn.__version__,
        "numpy": numpy.__version__,
        "pandas": pandas.__version__,
        "scipy": scipy.__version__,
    }


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    digest.update(path.read_bytes())
    return digest.hexdigest()
