"""Train, score, and store the Phase 4 gradient-boosted models."""

from __future__ import annotations

import hashlib
import json
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.advanced import ADVANCED_MODEL_VERSION
from football_analytics_ml.advanced.ablation import run_feature_ablation
from football_analytics_ml.advanced.artifacts import assert_output_directory, load_fitted_model, predictions_match, save_fitted_model
from football_analytics_ml.advanced.boosting import PROBABILITY_LABEL_UNCALIBRATED, fit_booster
from football_analytics_ml.advanced.calibration import temperature_experiment
from football_analytics_ml.advanced.comparison import build_model_comparison
from football_analytics_ml.advanced.config import AdvancedConfig
from football_analytics_ml.advanced.datasets import context_fingerprint_status, feature_columns_for_variant, load_variants
from football_analytics_ml.advanced.importance import importance_report
from football_analytics_ml.advanced.jsonutil import json_ready
from football_analytics_ml.advanced.ledger import ledger_rows, write_ledger
from football_analytics_ml.advanced.protocol import frozen_walk_forward_windows, protocol_frames
from football_analytics_ml.advanced.reporting import ablation_markdown, comparison_markdown, importance_markdown
from football_analytics_ml.advanced.scoring import score_frame
from football_analytics_ml.advanced.search import run_grid_search
from football_analytics_ml.cli.paths import ML_ROOT, ROOT
from football_analytics_ml.evaluation.calibration import reliability_svg
from football_analytics_ml.features.registry import DATASET_VERSION, FEATURE_SCHEMA_VERSION

PHASE3_SENTINELS = (
    ML_ROOT / "artifacts" / "reports" / "comparison.json",
    ML_ROOT / "artifacts" / "models" / "elo_baseline" / "model.json",
    ML_ROOT / "artifacts" / "predictions" / "elo_baseline_validation.json",
)


def run_experiment(config: AdvancedConfig, output_dir: Path, *, today: date | None = None) -> dict[str, Any]:
    """Fit six models and write reports. Phase 3 artifact files are not modified."""
    output = assert_output_directory(output_dir)
    output.mkdir(parents=True, exist_ok=True)
    started = datetime.now(timezone.utc)
    before = _hashes(PHASE3_SENTINELS)
    frames, metadata = load_variants(_resolve(config.dataset_dir))
    fingerprint = str(metadata["fingerprint"])
    context_status = _ensure_context_fingerprint(fingerprint)
    day = today or started.date()
    parts = {variant: protocol_frames(frame, config, day) for variant, frame in frames.items()}
    searches: dict[str, dict[str, Any]] = {}
    validation_report: dict[str, Any] = {"models": {}}
    calibration_report: dict[str, Any] = {"models": {}, "experiments": {}}
    importance: dict[str, Any] = {"models": {}}
    development_rows: list[dict[str, Any]] = []
    exposed_rows: list[dict[str, Any]] = []
    walk_rows: list[dict[str, Any]] = []
    for algorithm in ("xgboost", "lightgbm"):
        grid = config.xgboost_grid if algorithm == "xgboost" else config.lightgbm_grid
        for variant in ("A", "B", "C"):
            name = f"{algorithm}_{variant}"
            protocol = parts[variant]
            columns = feature_columns_for_variant(variant)
            print(f"search {name}", flush=True)
            search = run_grid_search(protocol.train, columns, algorithm, grid, config)
            searches[name] = search
            parameters = dict(search["selected_parameters"])
            print(f"fit {name} trees={search['selected_trees']}", flush=True)
            model = fit_booster(
                algorithm,
                protocol.train,
                columns,
                parameters,
                seed=config.random_seed,
                n_jobs=config.n_jobs,
                trees=int(search["selected_trees"]),
                missing_indicator_min_rate=config.missing_indicator_min_rate,
                missing_indicator_max_rate=config.missing_indicator_max_rate,
            )
            development = score_frame(
                model,
                protocol.validation,
                model_name=name,
                model_version=ADVANCED_MODEL_VERSION,
                minimum_segment_matches=config.minimum_segment_matches,
            )
            exposed = score_frame(
                model,
                protocol.exposed,
                model_name=name,
                model_version=ADVANCED_MODEL_VERSION,
                minimum_segment_matches=config.minimum_segment_matches,
            )
            walk = _walk_forward(
                algorithm,
                protocol.train,
                columns,
                parameters,
                int(search["selected_trees"]),
                config,
                name,
                variant,
                fingerprint,
            )
            _write_reliability(output, name, development["metrics"])
            model_dir = output / "models" / name
            save_fitted_model(
                model,
                model_dir,
                _metadata(
                    name,
                    variant,
                    fingerprint,
                    metadata,
                    config,
                    search,
                    model,
                    development["metrics"],
                    started,
                ),
            )
            reloaded, _ = load_fitted_model(model_dir)
            original = model.predict_proba(protocol.validation)
            restored = reloaded.predict_proba(protocol.validation)
            if not predictions_match(original, restored, tolerance=1e-5):
                raise RuntimeError(f"{name} did not reproduce its validation predictions after reload")
            validation_report["models"][name] = {
                "development_validation": development["metrics"],
                "exposed_retrospective": exposed["metrics"],
                "walk_forward": walk["summary"],
                "selected_search": {
                    "trial": search["selected_trial"],
                    "parameters": parameters,
                    "trees": search["selected_trees"],
                    "mean_log_loss": search["selected_mean_log_loss"],
                    "mean_brier_score": search["selected_mean_brier_score"],
                    "limitation": search["limitation"],
                },
                "reproduction_max_abs_diff": float(np.max(np.abs(original - restored))),
            }
            calibration_report["models"][name] = {
                "probability_label": PROBABILITY_LABEL_UNCALIBRATED,
                "development_validation": development["metrics"]["calibration"],
            }
            print(f"importance {name}", flush=True)
            importance["models"][name] = importance_report(
                model,
                protocol.validation,
                repeats=config.permutation_repeats,
                seed=config.random_seed,
            )
            development_rows.extend(
                _rows(protocol.validation, original, name, variant, fingerprint, "development_validation", "development_validation")
            )
            exposed_rows.extend(
                _rows(protocol.exposed, model.predict_proba(protocol.exposed), name, variant, fingerprint, "exposed_retrospective", "exposed_retrospective")
            )
            walk_rows.extend(walk["rows"])
            print(
                f"{name} development log loss {development['metrics']['log_loss']:.6f} "
                f"Brier {development['metrics']['brier_score']:.6f}",
                flush=True,
            )
    print("ablation", flush=True)
    frozen = {
        algorithm: {
            "parameters": searches[f"{algorithm}_A"]["selected_parameters"],
            "trees": searches[f"{algorithm}_A"]["selected_trees"],
        }
        for algorithm in ("xgboost", "lightgbm")
    }
    ablation = run_feature_ablation(frames["C"], parts["C"].train, parts["C"].validation, frozen, config)
    print("calibration experiment", flush=True)
    for algorithm in ("xgboost", "lightgbm"):
        for variant in ("A", "B", "C"):
            name = f"{algorithm}_{variant}"
            safe = pd.concat([parts[variant].train, parts[variant].validation], ignore_index=True)
            calibration_report["experiments"][name] = temperature_experiment(
                safe,
                feature_columns_for_variant(variant),
                algorithm,
                searches[name]["selected_parameters"],
                int(searches[name]["selected_trees"]),
                config,
            )
    write_ledger(pd.DataFrame(development_rows), output / "predictions" / "development_validation.parquet")
    write_ledger(pd.DataFrame(exposed_rows), output / "predictions" / "exposed_retrospective.parquet")
    write_ledger(pd.DataFrame(walk_rows), output / "predictions" / "walk_forward.parquet")
    prospective = {
        "rows_written": 0,
        "status": "no_eligible_future_fixtures",
        "reason": (
            "The aligned dataset used for this run contains finished historical matches. "
            "No prospective rows were written, and no logged_at was invented for historical predictions. "
            "A future fixture is stored only when the prediction is created strictly before kickoff."
        ),
    }
    _write_json(output / "prospective" / "protocol.json", prospective)
    after = _hashes(PHASE3_SENTINELS)
    if before != after:
        raise RuntimeError("Phase 3 artifact files changed during the Phase 4 run")
    comparison = build_model_comparison(
        output,
        bootstrap_resamples=config.bootstrap_resamples,
        random_seed=config.random_seed,
    )
    reports = output / "reports"
    reports.mkdir(parents=True, exist_ok=True)
    _write_json(reports / "hyperparameter_search.json", searches)
    _write_json(reports / "validation_metrics.json", validation_report)
    _write_json(reports / "calibration.json", calibration_report)
    _write_json(reports / "feature_importance.json", importance)
    _write_json(reports / "ablation.json", ablation)
    _write_json(reports / "comparison.json", comparison)
    (reports / "comparison.md").write_text(comparison_markdown(comparison), encoding="utf-8")
    (reports / "ablation.md").write_text(ablation_markdown(ablation), encoding="utf-8")
    (reports / "feature_importance.md").write_text(importance_markdown(importance), encoding="utf-8")
    _write_json(output / "experiment_config.json", config.to_dict())
    reproducibility = {
        "trained_at": started.isoformat(),
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "library_versions": _library_versions(),
        "random_seed": config.random_seed,
        "dataset_fingerprint": fingerprint,
        "feature_schema_version": FEATURE_SCHEMA_VERSION,
        "dataset_version": DATASET_VERSION,
        "dataset_rows": {variant: int(len(frame)) for variant, frame in frames.items()},
        "dataset_columns": {variant: int(frame.shape[1]) for variant, frame in frames.items()},
        "training_rows": int(len(parts["A"].train)),
        "development_validation_rows": int(len(parts["A"].validation)),
        "exposed_retrospective_rows": int(len(parts["A"].exposed)),
        "excluded_ongoing_seasons": list(parts["A"].excluded_ongoing),
        "context_models": context_status,
        "phase3_sentinels_unchanged": True,
        "phase3_sentinel_sha256": before,
        "known_limitations": [
            "2024/2025 and 2025/2026 are an exposed retrospective evaluation, not an untouched holdout.",
            "The ongoing season is excluded from training and from model selection.",
            "Result availability delay is an assumption, not a provider publication time.",
            "Some cup scores do not have verified regulation-time semantics and do not contribute goals or form.",
            "Historical publication times are partly based on documented assumptions.",
            "Early stopping and the grid share each search fold's training window. Development validation does not.",
            "Feature importance is not causal.",
            "Probabilities are not a recommendation to bet.",
        ],
    }
    _write_json(output / "reproducibility.json", reproducibility)
    return {"output": str(output), "comparison": comparison, "reproducibility": reproducibility}


def _walk_forward(
    algorithm: str,
    train: pd.DataFrame,
    columns: list[str],
    parameters: dict[str, Any],
    trees: int,
    config: AdvancedConfig,
    model_name: str,
    variant: str,
    fingerprint: str,
) -> dict[str, Any]:
    folds = []
    rows: list[dict[str, Any]] = []
    for training_seasons, score_season in frozen_walk_forward_windows(
        config.train_seasons,
        min_train_seasons=config.walk_forward_min_train_seasons,
    ):
        fit_rows = train.loc[train["season_name"].astype(str).isin(training_seasons)]
        score_rows = train.loc[train["season_name"].astype(str).eq(score_season)]
        model = fit_booster(
            algorithm,
            fit_rows,
            columns,
            parameters,
            seed=config.random_seed,
            n_jobs=config.n_jobs,
            trees=trees,
            missing_indicator_min_rate=config.missing_indicator_min_rate,
            missing_indicator_max_rate=config.missing_indicator_max_rate,
        )
        probabilities = model.predict_proba(score_rows)
        scored = score_frame(
            model,
            score_rows,
            model_name=model_name,
            model_version=ADVANCED_MODEL_VERSION,
            minimum_segment_matches=config.minimum_segment_matches,
            probabilities=probabilities,
        )
        folds.append(
            {
                "train_seasons": list(training_seasons),
                "score_season": score_season,
                "matches": scored["metrics"]["matches"],
                "log_loss": scored["metrics"]["log_loss"],
                "brier_score": scored["metrics"]["brier_score"],
                "accuracy": scored["metrics"]["accuracy"],
            }
        )
        rows.extend(
            _rows(
                score_rows,
                probabilities,
                model_name,
                variant,
                fingerprint,
                f"walk_forward:{score_season}",
                "walk_forward",
            )
        )
    return {
        "summary": {
            "hyperparameters_frozen": True,
            "used_for_selection": False,
            "limitation": (
                "These seasons also appear in the hyperparameter search. "
                "The tree count and other parameters stay at the selected values, "
                "but the score is a stability view, not a new holdout."
            ),
            "folds": folds,
        },
        "rows": rows,
    }


def _rows(
    frame: pd.DataFrame,
    probabilities: np.ndarray,
    model_name: str,
    variant: str,
    fingerprint: str,
    fold: str,
    role: str,
) -> list[dict[str, Any]]:
    return ledger_rows(
        frame,
        probabilities,
        model_name=model_name,
        model_version=ADVANCED_MODEL_VERSION,
        dataset_variant=variant,
        dataset_fingerprint=fingerprint,
        evaluation_fold=fold,
        evaluation_role=role,
        probability_label=PROBABILITY_LABEL_UNCALIBRATED,
    )


def _metadata(
    name: str,
    variant: str,
    fingerprint: str,
    dataset_metadata: dict[str, object],
    config: AdvancedConfig,
    search: dict[str, Any],
    model: Any,
    validation_metrics: dict[str, Any],
    trained_at: datetime,
) -> dict[str, Any]:
    return {
        "model_name": name,
        "model_version": ADVANCED_MODEL_VERSION,
        "dataset_variant": variant,
        "dataset_fingerprint": fingerprint,
        "feature_registry_version": FEATURE_SCHEMA_VERSION,
        "feature_set": dataset_metadata.get("feature_set"),
        "dataset_version": DATASET_VERSION,
        "training_period": list(config.train_seasons),
        "validation_period": list(config.validation_seasons),
        "exposed_retrospective_period": list(config.exposed_seasons),
        "class_order": ["H", "D", "A"],
        "hyperparameters": model.parameters,
        "search_mean_log_loss": search["selected_mean_log_loss"],
        "library_versions": _library_versions(),
        "random_seed": config.random_seed,
        "trained_at": trained_at.isoformat(),
        "validation_metrics": {
            "log_loss": validation_metrics["log_loss"],
            "brier_score": validation_metrics["brier_score"],
            "accuracy": validation_metrics["accuracy"],
            "matches": validation_metrics["matches"],
        },
        "device": "cpu",
        "scaling": "none",
    }


def _write_reliability(output: Path, name: str, metrics: dict[str, Any]) -> None:
    directory = output / "reports" / "reliability" / name
    directory.mkdir(parents=True, exist_ok=True)
    for label in ("H", "D", "A"):
        svg = reliability_svg(metrics["calibration"][label], title=f"{name} {label}")
        (directory / f"reliability_{label}.svg").write_text(svg, encoding="utf-8")


def _ensure_context_fingerprint(fingerprint: str) -> dict[str, object]:
    status = context_fingerprint_status(fingerprint)
    if status["matches_current_dataset"]:
        status["regenerated"] = False
        return status
    from football_analytics_ml.cli.export_context_predictions import main as export_context
    from football_analytics_ml.cli.train_context_models import main as train_context

    print("regenerate context evaluation", flush=True)
    train_context()
    export_context()
    refreshed = context_fingerprint_status(fingerprint)
    refreshed["regenerated"] = True
    if not refreshed["matches_current_dataset"]:
        raise RuntimeError("context evaluation fingerprint still does not match the dataset")
    return refreshed


def _library_versions() -> dict[str, str]:
    import lightgbm
    import numpy
    import pandas
    import scipy
    import sklearn
    import xgboost

    return {
        "xgboost": xgboost.__version__,
        "lightgbm": lightgbm.__version__,
        "scikit_learn": sklearn.__version__,
        "numpy": numpy.__version__,
        "pandas": pandas.__version__,
        "scipy": scipy.__version__,
    }


def _hashes(paths: tuple[Path, ...]) -> dict[str, str]:
    return {str(path): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths if path.is_file()}


def _write_json(path: Path, payload: Any) -> None:
    if payload is None:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(json_ready(payload), indent=2) + "\n", encoding="utf-8")


def _resolve(path: str) -> Path:
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (ROOT / candidate).resolve()
