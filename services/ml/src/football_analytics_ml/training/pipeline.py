"""Chronological training, selection, and final evaluation.

Hyperparameters are chosen from the training and validation blocks. The test
block is scored once, after that choice is stored. Walk-forward uses the same
frozen parameters and does not search again.
"""

from __future__ import annotations

import hashlib
import platform
import time
from datetime import date, datetime, timezone
from typing import Any

import pandas as pd

from football_analytics_ml import __version__
from football_analytics_ml.dataset.splits import (
    ChronologicalSplit,
    infer_ongoing_season_names,
    split_by_seasons,
)
from football_analytics_ml.evaluation.calibration import calibration_report, reliability_svg
from football_analytics_ml.evaluation.comparisons import compare_models
from football_analytics_ml.evaluation.metrics import evaluate_predictions, segment_metrics
from football_analytics_ml.evaluation.reports import comparison_markdown, model_summary_markdown, write_json
from football_analytics_ml.evaluation.walk_forward import assert_available_before_cutoff, season_walk_forward
from football_analytics_ml.models.base import MatchPrediction
from football_analytics_ml.models.serialization import save_model
from football_analytics_ml.training.configuration import TrainingConfig
from football_analytics_ml.training.optimization import build_model, select_parameters

PREFERRED_SEASON_COUNT = 8


def run_training(
    frame: pd.DataFrame,
    metadata: dict[str, Any],
    quality: dict[str, Any],
    config: TrainingConfig,
    artifact_dir,
    *,
    sensitivity_frame: pd.DataFrame | None = None,
    sensitivity_metadata: dict[str, Any] | None = None,
    source_counts_before: dict[str, int] | None = None,
    source_counts_after: dict[str, int] | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    """Train, select, and evaluate. Returns the comparison report."""
    from pathlib import Path

    output = Path(artifact_dir)
    _require_quality(quality)
    current_day = today or datetime.now(timezone.utc).date()
    protocol = resolve_protocol(frame, config, current_day)
    audit = {
        "rows": int(len(frame)),
        "competitions": sorted(set(frame["competition_name"].astype(str))) if "competition_name" in frame.columns else [],
        "seasons": sorted(set(frame["season_name"].astype(str))),
        "protocol": protocol["name"],
        "warnings": protocol["warnings"],
        "source_tables_unchanged": source_counts_before == source_counts_after,
        "source_counts_before": source_counts_before,
        "source_counts_after": source_counts_after,
    }
    write_json(output / "reports" / "data_audit.json", audit)
    if protocol["split"] is None:
        readiness = {
            "status": "insufficient_history",
            "reason": "Fewer than two seasons are available. Models were not scored as evidence of predictive performance.",
            "audit": audit,
        }
        write_json(output / "reports" / "readiness.json", readiness)
        return readiness

    split: ChronologicalSplit = protocol["split"]
    delay = float(metadata.get("availability_assumptions", {}).get("result_availability_delay_hours", config.result_availability_delay_hours))
    _assert_protocol_time(split, delay)
    dataset_elo = _dataset_elo(metadata)
    history = frame
    started = time.perf_counter()
    selection = select_parameters(split.train, split.validation, config, dataset_elo=dataset_elo, history=history)
    selection_report = {
        "selected_before_test_evaluation": True,
        "test_rows_read": False,
        "selection": selection,
        "duration_seconds": time.perf_counter() - started,
    }
    write_json(output / "reports" / "parameter_selection.json", selection_report)

    refit_frame = pd.concat([split.train, split.validation], ignore_index=True)
    _assert_refit_available(refit_frame, split.test, delay)
    validation_predictions: dict[str, list[MatchPrediction]] = {}
    test_predictions: dict[str, list[MatchPrediction]] = {}
    model_reports: list[dict[str, Any]] = []
    versions = _runtime_versions()
    fingerprint = _fingerprint(frame, metadata)
    for model_name, chosen in selection["selected"].items():
        parameters = chosen["parameters"]
        fit_started = time.perf_counter()
        model = build_model(model_name, parameters, config, dataset_elo)
        model.fit(refit_frame)
        fit_seconds = time.perf_counter() - fit_started
        predict_started = time.perf_counter()
        # Validation metrics for the selected parameters were measured on the
        # pre-refit model. The artifact is the refit used for the test block.
        fitted_for_validation = build_model(model_name, parameters, config, dataset_elo)
        fitted_for_validation.fit(split.train)
        validation_predictions[model_name] = fitted_for_validation.predict(split.validation, history=history)
        test_predictions[model_name] = model.predict(split.test, history=history) if len(split.test) else []
        predict_seconds = time.perf_counter() - predict_started
        report = _model_report(
            model_name=model_name,
            parameters=parameters,
            model=model,
            split=split,
            validation_predictions=validation_predictions[model_name],
            test_predictions=test_predictions[model_name],
            config=config,
            metadata=metadata,
            fingerprint=fingerprint,
            versions=versions,
            fit_seconds=fit_seconds,
            predict_seconds=predict_seconds,
            warnings=list(protocol["warnings"]),
            selection_trial=chosen,
        )
        if config.walk_forward_enabled and protocol["walk_forward_frame"] is not None:
            walk = season_walk_forward(
                protocol["walk_forward_frame"],
                factory=lambda parameters=parameters, model_name=model_name: build_model(model_name, parameters, config, dataset_elo),
                min_train_seasons=config.walk_forward_min_train_seasons,
                test_seasons=config.walk_forward_test_seasons,
                validation_seasons=0,
                ongoing_season_names=protocol["ongoing"],
                result_availability_delay_hours=delay,
            )
            report["walk_forward"] = {
                "warning": walk["warning"],
                "folds": walk["folds"],
                "hyperparameters_searched": False,
                "predictions": len(walk["predictions"]),
            }
            write_json(output / "predictions" / f"{model_name}_walk_forward.json", {"predictions": walk["predictions"]})
        model_reports.append(report)
        save_model(
            model,
            {
                "training_period": report["training_period"],
                "dataset_fingerprint": fingerprint,
                "feature_schema_version": metadata.get("feature_schema_version"),
                "dataset_version": metadata.get("dataset_version"),
                "result_availability_delay_hours": delay,
                "availability_is_assumed": True,
                "random_seed": config.random_seed,
                "software": versions,
                "trained_at": datetime.now(timezone.utc).isoformat(),
                "selected_parameters": parameters,
            },
            output / "models" / model_name / "model.json",
        )
        write_json(output / "reports" / f"{model_name}.json", report)
        (output / "reports" / f"{model_name}.md").write_text(model_summary_markdown(report), encoding="utf-8")
        _write_predictions(output / "predictions" / f"{model_name}_validation.json", validation_predictions[model_name])
        _write_predictions(output / "predictions" / f"{model_name}_test.json", test_predictions[model_name])
        _write_reliability(output / "reports" / model_name, report)

    comparison = compare_models(
        validation_predictions,
        test_predictions if len(split.test) else None,
        {"validation": split.validation, "test": split.test},
    )
    comparison["protocol"] = protocol["name"]
    comparison["warnings"] = protocol["warnings"]
    comparison["limitations"] = _limitations(protocol, metadata)
    write_json(output / "reports" / "comparison.json", comparison)
    (output / "reports" / "comparison.md").write_text(comparison_markdown(comparison), encoding="utf-8")
    if sensitivity_frame is not None:
        sensitivity = _sensitivity(
            frame,
            sensitivity_frame,
            split,
            config,
            dataset_elo,
            selection["selected"]["elo_baseline"]["parameters"],
            sensitivity_metadata or {},
        )
        write_json(output / "reports" / "availability_sensitivity.json", sensitivity)
    return comparison


def resolve_protocol(frame: pd.DataFrame, config: TrainingConfig, today: date) -> dict[str, Any]:
    """Use the configured season blocks when they exist. Otherwise shorten them."""
    ordered = _season_names(frame)
    ongoing = infer_ongoing_season_names(ordered, today) if config.exclude_ongoing_seasons else []
    usable = [name for name in ordered if name not in ongoing]
    warnings: list[str] = []
    if ongoing:
        warnings.append("Excluded ongoing seasons: " + ", ".join(ongoing))
    requested = [*config.train_seasons, *config.validation_seasons, *config.test_seasons]
    if requested and all(name in usable for name in requested) and len(usable) >= PREFERRED_SEASON_COUNT:
        assigned = frame.loc[frame["season_name"].astype(str).isin(requested)].reset_index(drop=True)
        split = split_by_seasons(
            assigned,
            train_seasons=config.train_seasons,
            validation_seasons=config.validation_seasons,
            test_seasons=config.test_seasons,
            season_column="season_name",
        )
        return {
            "name": "configured",
            "split": split,
            "warnings": warnings,
            "ongoing": ongoing,
            "walk_forward_frame": frame.loc[~frame["season_name"].astype(str).isin(ongoing)].reset_index(drop=True),
        }
    warnings.append(
        "The configured 2016/2017–2025/2026 protocol is not fully available. "
        f"{len(usable)} completed season names can be used. "
        "A single season is not treated as evidence of model performance."
    )
    if len(usable) < 2:
        return {"name": "insufficient", "split": None, "warnings": warnings, "ongoing": ongoing, "walk_forward_frame": None}
    test_count = 2 if len(usable) >= 6 else 1
    validation_count = 1
    test_names = usable[-test_count:]
    validation_names = usable[-(test_count + validation_count) : -test_count]
    train_names = usable[: -(test_count + validation_count)]
    if not train_names:
        return {"name": "insufficient", "split": None, "warnings": warnings, "ongoing": ongoing, "walk_forward_frame": None}
    assigned = frame.loc[frame["season_name"].astype(str).isin(usable)].reset_index(drop=True)
    split = split_by_seasons(
        assigned,
        train_seasons=train_names,
        validation_seasons=validation_names,
        test_seasons=test_names,
        season_column="season_name",
    )
    warnings.append(
        "Adjusted split. Train: "
        + ", ".join(train_names)
        + ". Validation: "
        + ", ".join(validation_names)
        + ". Test: "
        + ", ".join(test_names)
        + "."
    )
    return {
        "name": "adjusted",
        "split": split,
        "warnings": warnings,
        "ongoing": ongoing,
        "walk_forward_frame": assigned,
    }


def _assert_protocol_time(split: ChronologicalSplit, delay_hours: float) -> None:
    assert_available_before_cutoff(ChronologicalSplit(split.train, split.train.iloc[0:0], split.validation, None), delay_hours)
    if len(split.test):
        past = pd.concat([split.train, split.validation], ignore_index=True)
        assert_available_before_cutoff(ChronologicalSplit(past, past.iloc[0:0], split.test, None), delay_hours)
    identifiers = (
        split.train["match_id"].astype(str).tolist()
        + split.validation["match_id"].astype(str).tolist()
        + split.test["match_id"].astype(str).tolist()
    )
    if len(identifiers) != len(set(identifiers)):
        raise ValueError("train, validation, and test overlap")


def _assert_refit_available(refit: pd.DataFrame, test: pd.DataFrame, delay_hours: float) -> None:
    if len(test):
        assert_available_before_cutoff(ChronologicalSplit(refit, refit.iloc[0:0], test, None), delay_hours)


def _model_report(
    *,
    model_name: str,
    parameters: dict[str, Any],
    model: Any,
    split: ChronologicalSplit,
    validation_predictions: list[MatchPrediction],
    test_predictions: list[MatchPrediction],
    config: TrainingConfig,
    metadata: dict[str, Any],
    fingerprint: str,
    versions: dict[str, str],
    fit_seconds: float,
    predict_seconds: float,
    warnings: list[str],
    selection_trial: dict[str, Any],
) -> dict[str, Any]:
    validation_predictions = _order_like(validation_predictions, split.validation)
    test_predictions = _order_like(test_predictions, split.test) if test_predictions else []
    validation = evaluate_predictions(validation_predictions, split.validation)
    validation["calibration"] = calibration_report(validation_predictions, split.validation["match_result"])
    validation["by_competition"] = segment_metrics(
        validation_predictions, split.validation, "competition_name", minimum_matches=config.minimum_segment_matches
    )
    validation["by_season"] = segment_metrics(
        validation_predictions, split.validation, "season_name", minimum_matches=config.minimum_segment_matches
    )
    test_report = None
    if test_predictions:
        test_report = evaluate_predictions(test_predictions, split.test)
        test_report["calibration"] = calibration_report(test_predictions, split.test["match_result"])
        test_report["by_competition"] = segment_metrics(
            test_predictions, split.test, "competition_name", minimum_matches=config.minimum_segment_matches
        )
        test_report["by_season"] = segment_metrics(
            test_predictions, split.test, "season_name", minimum_matches=config.minimum_segment_matches
        )
        test_report["used_for_selection"] = False
    return {
        "model": model_name,
        "model_version": model.version,
        "parameters": parameters,
        "selection_validation_log_loss": selection_trial["validation_log_loss"],
        "selection_validation_brier_score": selection_trial["validation_brier_score"],
        "training_matches": int(len(split.train) + len(split.validation)),
        "selection_training_matches": int(len(split.train)),
        "training_period": {
            "selection_train_seasons": sorted(set(split.train["season_name"].astype(str))),
            "validation_seasons": sorted(set(split.validation["season_name"].astype(str))),
            "refit_seasons": sorted(set(pd.concat([split.train, split.validation])["season_name"].astype(str))),
            "test_seasons": sorted(set(split.test["season_name"].astype(str))) if len(split.test) else [],
        },
        "dataset_fingerprint": fingerprint,
        "feature_schema_version": metadata.get("feature_schema_version"),
        "assumed_result_availability_delay_hours": metadata.get("availability_assumptions", {}).get(
            "result_availability_delay_hours"
        ),
        "availability_statement": metadata.get("availability_assumptions", {}).get("statement"),
        "validation": validation,
        "test": test_report,
        "fit_seconds": fit_seconds,
        "predict_seconds": predict_seconds,
        "software": versions,
        "random_seed": config.random_seed,
        "warnings": warnings,
    }


def _sensitivity(
    primary: pd.DataFrame,
    delayed: pd.DataFrame,
    split: ChronologicalSplit,
    config: TrainingConfig,
    dataset_elo: dict[str, float],
    elo_parameters: dict[str, Any],
    delayed_metadata: dict[str, Any],
) -> dict[str, Any]:
    """Compare the 3-hour assumption with a slower availability delay.

    Season-blocked goal models do not see a different match set when the gap
    between the training block and the validation block is longer than the
    delay. Elo features can still change inside a season.
    """
    left = primary[["match_id", "elo_difference", "season_name"]].copy()
    right = delayed[["match_id", "elo_difference"]].copy()
    merged = left.merge(right, on="match_id", suffixes=("_primary", "_delayed"))
    changed = merged["elo_difference_primary"].astype(float) != merged["elo_difference_delayed"].astype(float)
    validation_ids = set(split.validation["match_id"].astype(str))
    primary_validation = split.validation
    delayed_validation = delayed.loc[delayed["match_id"].astype(str).isin(validation_ids)].copy()
    delayed_train_ids = set(split.train["match_id"].astype(str))
    delayed_train = delayed.loc[delayed["match_id"].astype(str).isin(delayed_train_ids)].copy()
    # Keep the already selected regularization. Do not search on this frame.
    frozen = dict(elo_parameters)
    primary_model = build_model("elo_baseline", frozen, config, dataset_elo)
    primary_model.fit(split.train)
    delayed_elo = dict(dataset_elo)
    delayed_model = build_model("elo_baseline", frozen, config, delayed_elo)
    delayed_model.fit(delayed_train)
    primary_predictions = primary_model.predict(primary_validation, history=primary)
    delayed_predictions = delayed_model.predict(delayed_validation, history=delayed)
    from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss

    return {
        "primary_delay_hours": config.result_availability_delay_hours,
        "comparison_delay_hours": config.sensitivity_delay_hours,
        "assumption": "Both delays are modeling assumptions, not verified publication times.",
        "matches_compared": int(len(merged)),
        "elo_difference_changed_matches": int(changed.sum()),
        "elo_difference_changed_share": float(changed.mean()) if len(merged) else None,
        "selected_elo_parameters_held_fixed": frozen,
        "primary_validation_log_loss": multiclass_log_loss(primary_predictions, primary_validation["match_result"])["log_loss"],
        "delayed_validation_log_loss": multiclass_log_loss(delayed_predictions, delayed_validation["match_result"])["log_loss"],
        "primary_validation_brier_score": multiclass_brier_score(primary_predictions, primary_validation["match_result"]),
        "delayed_validation_brier_score": multiclass_brier_score(delayed_predictions, delayed_validation["match_result"]),
        "delayed_dataset_fingerprint": delayed_metadata.get("source_fingerprint"),
        "used_for_model_selection": False,
    }


def _require_quality(quality: dict[str, Any]) -> None:
    if not quality.get("accounting_ok", False):
        raise ValueError("dataset quality accounting failed")
    if quality.get("duplicate_match_ids"):
        raise ValueError("dataset contains duplicate match ids")


def _dataset_elo(metadata: dict[str, Any]) -> dict[str, float]:
    elo = metadata.get("elo", {})
    return {
        "initial_rating": float(elo.get("initial_rating", 1500.0)),
        "k_factor": float(elo.get("k_factor", 20.0)),
        "home_advantage": float(elo.get("home_advantage", 100.0)),
        "offseason_regression": float(elo.get("offseason_regression", 0.0)),
    }


def _season_names(frame: pd.DataFrame) -> list[str]:
    ordered = frame.sort_values(["kickoff_time", "match_id"], kind="mergesort")
    names: list[str] = []
    for name in ordered["season_name"].astype(str):
        if name not in names:
            names.append(name)
    return names


def _fingerprint(frame: pd.DataFrame, metadata: dict[str, Any]) -> str:
    source = metadata.get("source_fingerprint")
    digest = hashlib.sha256()
    if isinstance(source, str):
        digest.update(source.encode())
    for match_id, result, kickoff in zip(
        frame["match_id"].astype(str),
        frame["match_result"].astype(str),
        pd.to_datetime(frame["kickoff_time"], utc=True).astype(str),
        strict=True,
    ):
        digest.update(f"{match_id}|{result}|{kickoff}\n".encode())
    return digest.hexdigest()


def _runtime_versions() -> dict[str, str]:
    import numpy
    import pandas
    import scipy
    import sklearn

    return {
        "python": platform.python_version(),
        "football_analytics_ml": __version__,
        "numpy": numpy.__version__,
        "pandas": pandas.__version__,
        "scipy": scipy.__version__,
        "scikit_learn": sklearn.__version__,
    }


def _order_like(predictions: list[MatchPrediction], frame: pd.DataFrame) -> list[MatchPrediction]:
    order = {match_id: position for position, match_id in enumerate(frame["match_id"].astype(str))}
    return sorted(predictions, key=lambda item: order[item.match_id])


def _limitations(protocol: dict[str, Any], metadata: dict[str, Any]) -> list[str]:
    notes = [
        "Probabilities are estimates. They are not a recommendation to bet and they are not a measure of profit.",
        "Result availability uses an assumed delay stored in the dataset metadata. It is not a provider publication time.",
        "Bookmaker prices are not model inputs.",
    ]
    notes.extend(protocol["warnings"])
    for warning in metadata.get("warnings", []):
        notes.append(str(warning))
    return notes


def _write_predictions(path, predictions: list[MatchPrediction]) -> None:
    write_json(path, {"predictions": [item.as_dict() for item in predictions]})


def _write_reliability(directory, report: dict[str, Any]) -> None:
    from pathlib import Path

    target = Path(directory)
    target.mkdir(parents=True, exist_ok=True)
    calibration = report["validation"]["calibration"]
    for label, title in (("H", "Home win"), ("D", "Draw"), ("A", "Away win")):
        svg = reliability_svg(calibration[label], title=f"{report['model']} validation {title}")
        (target / f"reliability_{label}.svg").write_text(svg, encoding="utf-8")
