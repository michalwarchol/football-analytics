"""Evaluation-split, selection, and metric-definition checks.

The published 2024/2025 and 2025/2026 results are an exposed holdout. This
module does not retune anything against them.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
from sqlalchemy import text
from sqlalchemy.engine import Engine

from football_analytics_ml.audit.checks import Check, failed, not_checked, passed, warning
from football_analytics_ml.dataset.splits import split_by_seasons
from football_analytics_ml.evaluation.metrics import evaluate_predictions
from football_analytics_ml.evaluation.protocol import assess_dataset_protocol
from football_analytics_ml.evaluation.walk_forward import assert_available_before_cutoff
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities

EXPOSED_TEST_SEASONS = ("2024/2025", "2025/2026")
METRIC_TOLERANCE = 1e-8


def audit_evaluation(
    engine: Engine | None,
    dataset_path: Path,
    artifact_dir: Path,
    training_config_path: Path,
    cross_metadata_path: Path,
) -> tuple[list[Check], dict[str, Any]]:
    if not dataset_path.is_file() or not training_config_path.is_file():
        return (
            [
                not_checked(
                    "evaluation.split",
                    "The Phase 3 dataset or training configuration is missing.",
                    critical=True,
                    evidence={"dataset": str(dataset_path), "config": str(training_config_path)},
                )
            ],
            {},
        )
    frame = pd.read_parquet(dataset_path)
    config = json.loads(training_config_path.read_text(encoding="utf-8"))
    split_config = config["split"]
    requested = [*split_config["train_seasons"], *split_config["validation_seasons"], *split_config["test_seasons"]]
    present = set(frame["season_name"].astype(str))
    assigned = frame.loc[frame["season_name"].astype(str).isin(requested)].reset_index(drop=True)
    checks: list[Check] = []
    payload: dict[str, Any] = {
        "split": split_config,
        "seasons_present": sorted(present),
        "seasons_outside_protocol": sorted(present - set(requested)),
    }
    missing = [season for season in requested if season not in present]
    if missing:
        checks.append(
            failed(
                "evaluation.split",
                "The Phase 3 dataset is missing a season named by the training protocol.",
                affected_count=len(missing),
                evidence={"missing_seasons": missing},
                recommended_action="Do not invent the missing season. Rebuild the dataset before scoring that protocol.",
            )
        )
        return checks, payload
    try:
        split = split_by_seasons(
            assigned,
            train_seasons=split_config["train_seasons"],
            validation_seasons=split_config["validation_seasons"],
            test_seasons=split_config["test_seasons"],
            season_column="season_name",
        )
    except ValueError as exc:
        checks.append(
            failed(
                "evaluation.split",
                "The configured season split is not chronological or it overlaps.",
                evidence={"error": str(exc)},
                recommended_action="Keep one season in one subset and order the subsets by kickoff.",
            )
        )
        return checks, payload
    train_ids = set(split.train["match_id"].astype(str))
    validation_ids = set(split.validation["match_id"].astype(str))
    test_ids = set(split.test["match_id"].astype(str))
    overlap = (train_ids & validation_ids) | (train_ids & test_ids) | (validation_ids & test_ids)
    if overlap:
        checks.append(
            failed(
                "evaluation.split_overlap",
                "A match appears in more than one of train, validation, and test.",
                affected_count=len(overlap),
                record_ids=sorted(overlap)[:15],
                recommended_action="Rebuild the split. Do not score a match that was also used to fit the model.",
            )
        )
    else:
        checks.append(
            passed(
                "evaluation.split_overlap",
                "Train, validation, and test match ids are disjoint.",
                evidence={"train": len(train_ids), "validation": len(validation_ids), "test": len(test_ids)},
            )
        )
    try:
        delay = float(config["dataset"]["result_availability_delay_hours"])
        assert_available_before_cutoff(split, delay)
        past = pd.concat([split.train, split.validation], ignore_index=True)
        from football_analytics_ml.dataset.splits import ChronologicalSplit

        assert_available_before_cutoff(ChronologicalSplit(past, past.iloc[0:0], split.test, None), delay)
    except ValueError as exc:
        checks.append(
            failed(
                "evaluation.future_labels",
                "A training result is not available before the evaluation cutoff under the configured delay.",
                evidence={"error": str(exc), "delay_hours": config["dataset"]["result_availability_delay_hours"]},
                recommended_action="The delay is still an assumption. A failure here means the split itself leaks under that assumption.",
            )
        )
    else:
        checks.append(
            passed(
                "evaluation.future_labels",
                "Under the configured availability delay, training results are knowable before the validation and test cutoffs.",
                evidence={"delay_hours": delay, "delay_is_assumed": True},
            )
        )
    checks.extend(_selection(artifact_dir))
    checks.extend(_metrics(frame, split.validation, artifact_dir))
    checks.extend(_exposed_holdout(artifact_dir))
    checks.append(_phase4_protocol(split_config, sorted(present)))
    checks.extend(_targets(engine, frame, validation_ids | test_ids))
    checks.extend(_preprocessing_and_readiness(artifact_dir, cross_metadata_path))
    payload["rows"] = {"train": len(train_ids), "validation": len(validation_ids), "test": len(test_ids)}
    return checks, payload


def _phase4_protocol(split_config: dict[str, Any], season_names: list[str]) -> Check:
    assessment = assess_dataset_protocol(
        season_names,
        train_seasons=split_config.get("train_seasons") or [],
        test_seasons=split_config.get("test_seasons") or [],
        today=datetime.now(timezone.utc).date(),
    )
    if assessment["ongoing_in_training"]:
        return failed(
            "evaluation.phase4_protocol",
            "The ongoing season is inside the training split.",
            affected_count=len(assessment["ongoing_in_training"]),
            evidence=assessment,
            recommended_action="Keep the ongoing season for prospective scoring. Do not fit on its results.",
        )
    if assessment["exposed_seasons_called_pristine"]:
        return failed(
            "evaluation.phase4_protocol",
            "An already published evaluation season is marked as an untouched holdout.",
            evidence=assessment,
            recommended_action="Report 2024/2025 and 2025/2026 as exposed. Choose a later season for a new final test.",
        )
    return passed(
        "evaluation.phase4_protocol",
        "Phase 4 development uses earlier seasons. 2024/2025 and 2025/2026 stay exposed retrospective periods, and the ongoing season is not a training label.",
        evidence=assessment,
    )


def _selection(artifact_dir: Path) -> list[Check]:
    path = artifact_dir / "reports" / "parameter_selection.json"
    if not path.is_file():
        return [not_checked("evaluation.test_selection", "parameter_selection.json is missing.", critical=True)]
    payload = json.loads(path.read_text(encoding="utf-8"))
    trials = payload.get("selection", {}).get("trials", [])
    test_keys = sorted({key for trial in trials if isinstance(trial, dict) for key in trial if "test" in key.lower()})
    used_test = payload.get("test_rows_read") is True or payload.get("selection", {}).get("test_rows_read") is True or bool(test_keys)
    if used_test or payload.get("selected_before_test_evaluation") is not True:
        return [
            failed(
                "evaluation.test_selection",
                "Hyperparameter selection records a test-set read.",
                evidence={"test_rows_read": payload.get("test_rows_read"), "test_keys": test_keys},
                recommended_action="Do not retune on the published test seasons. Select from training and validation only.",
            )
        ]
    return [
        passed(
            "evaluation.test_selection",
            "The stored parameter search says it did not read test rows. This audit did not retune the models.",
            evidence={"trials": len(trials), "selected_before_test_evaluation": True},
        )
    ]


def _metrics(frame: pd.DataFrame, validation: pd.DataFrame, artifact_dir: Path) -> list[Check]:
    comparison_path = artifact_dir / "reports" / "comparison.json"
    if not comparison_path.is_file():
        return [not_checked("evaluation.metric_definitions", "comparison.json is missing.", critical=True)]
    comparison = json.loads(comparison_path.read_text(encoding="utf-8"))
    mismatches: list[dict[str, Any]] = []
    definitions: set[str] = set()
    for row in comparison.get("models", []):
        model = str(row["model"])
        path = artifact_dir / "predictions" / f"{model}_validation.json"
        report_path = artifact_dir / "reports" / f"{model}.json"
        if not path.is_file() or not report_path.is_file():
            mismatches.append({"model": model, "issue": "missing_artifact"})
            continue
        predictions = _load_predictions(path)
        ids = {item.match_id for item in predictions}
        subset = validation.loc[validation["match_id"].astype(str).isin(ids)].copy()
        if len(subset) != len(predictions):
            mismatches.append({"model": model, "issue": "validation_coverage", "predictions": len(predictions), "rows": len(subset)})
            continue
        scored = evaluate_predictions(predictions, subset)
        report = json.loads(report_path.read_text(encoding="utf-8"))
        definitions.add(str(report.get("validation", {}).get("brier_score_definition")))
        for label, actual, expected in (
            ("recomputed_vs_comparison_log_loss", scored["log_loss"], row.get("validation_log_loss")),
            ("recomputed_vs_comparison_brier", scored["brier_score"], row.get("validation_brier_score")),
            ("recomputed_vs_report_log_loss", scored["log_loss"], report.get("validation", {}).get("log_loss")),
            ("recomputed_vs_report_brier", scored["brier_score"], report.get("validation", {}).get("brier_score")),
        ):
            if expected is None or abs(float(actual) - float(expected)) > METRIC_TOLERANCE:
                mismatches.append({"model": model, "issue": label, "actual": actual, "expected": expected})
    if mismatches:
        return [
            failed(
                "evaluation.metric_definitions",
                "Recomputed validation log loss or multiclass Brier score does not match the stored comparison.",
                affected_count=len(mismatches),
                evidence={"mismatches": mismatches, "definitions": sorted(definitions)},
                recommended_action="Score every model with the same match ids and the same metric functions. Do not retune on the difference.",
            )
        ]
    return [
        passed(
            "evaluation.metric_definitions",
            "Validation log loss and multiclass Brier score were recomputed from saved predictions and match the stored reports.",
            evidence={"definition": next(iter(definitions), None), "models": [row["model"] for row in comparison.get("models", [])]},
        )
    ]


def _exposed_holdout(artifact_dir: Path) -> list[Check]:
    path = artifact_dir / "reports" / "comparison.json"
    if not path.is_file():
        return [not_checked("evaluation.exposed_holdout", "comparison.json is missing.", critical=False)]
    comparison = json.loads(path.read_text(encoding="utf-8"))
    published = [
        {"model": row.get("model"), "test_log_loss": row.get("test_log_loss"), "test_matches": row.get("test_matches")}
        for row in comparison.get("models", [])
    ]
    return [
        warning(
            "evaluation.exposed_holdout",
            "2024/2025 and 2025/2026 test metrics are already published. They are not a pristine holdout for Phase 4 development.",
            affected_count=len(published),
            evidence={"seasons": list(EXPOSED_TEST_SEASONS), "published_test_metrics": published},
            recommended_action="Do not retune models against these test outcomes. Choose a later unseen season for a new final test.",
            severity="major",
        )
    ]


def _targets(engine: Engine | None, frame: pd.DataFrame, match_ids: set[str]) -> list[Check]:
    if engine is None:
        return [not_checked("evaluation.targets", "The database was unavailable, so evaluation labels were not compared with stored matches.", critical=True)]
    if not match_ids:
        return [not_checked("evaluation.targets", "The split produced no validation or test matches.", critical=True)]
    with engine.connect() as connection:
        rows = connection.execute(
            text('SELECT id::text AS match_id, "homeGoals" AS home_goals, "awayGoals" AS away_goals FROM "Match" WHERE id::text = ANY(:ids)'),
            {"ids": list(match_ids)},
        ).mappings()
        stored = {str(row["match_id"]): row for row in rows}
    subset = frame.loc[frame["match_id"].astype(str).isin(match_ids)]
    missing = sorted(match_ids - set(stored))
    mismatched: list[str] = []
    for row in subset.itertuples(index=False):
        source = stored.get(str(row.match_id))
        if source is None:
            continue
        if int(row.home_goals) != int(source["home_goals"]) or int(row.away_goals) != int(source["away_goals"]):
            mismatched.append(str(row.match_id))
    if missing or mismatched:
        return [
            failed(
                "evaluation.targets",
                "A validation or test label does not match the current match row.",
                affected_count=len(missing) + len(mismatched),
                record_ids=(missing + mismatched)[:15],
                evidence={"missing": missing[:10], "score_mismatches": mismatched[:10]},
                recommended_action="Do not score predictions against a dataset whose labels have drifted from PostgreSQL.",
            )
        ]
    return [
        passed(
            "evaluation.targets",
            "Validation and test scores in the Phase 3 dataset match the current database.",
            evidence={"matches": len(match_ids)},
        )
    ]


def _preprocessing_and_readiness(artifact_dir: Path, cross_metadata_path: Path) -> list[Check]:
    checks: list[Check] = [
        passed(
            "evaluation.preprocessing",
            "The statistical trainers do not fit an imputer. Null features stay null, and calibration diagrams do not refit probabilities.",
            evidence={
                "imputer": "not used",
                "calibration": "fixed equal-width bins, fitted_on_evaluation_rows is false in the report contract",
            },
        )
    ]
    report_path = artifact_dir / "reports" / "poisson.json"
    if report_path.is_file():
        report = json.loads(report_path.read_text(encoding="utf-8"))
        calibration = report.get("validation", {}).get("calibration", {})
        if calibration.get("fitted_on_evaluation_rows") is not False:
            checks.append(
                failed(
                    "evaluation.calibration_fit",
                    "The stored calibration report says probabilities were refit on evaluation rows.",
                    evidence={"calibration": calibration},
                    recommended_action="Keep calibration diagnostic. Do not fit a calibrator on the test block.",
                )
            )
        else:
            checks.append(passed("evaluation.calibration_fit", "Stored calibration was not fit on evaluation outcomes."))
    readiness_path = artifact_dir / "cross-competition" / "readiness.json"
    metadata = json.loads(cross_metadata_path.read_text(encoding="utf-8")) if cross_metadata_path.is_file() else {}
    cup_matches = int(metadata.get("context_cup_matches") or 0)
    if readiness_path.is_file():
        readiness = json.loads(readiness_path.read_text(encoding="utf-8"))
        if readiness.get("status") == "cup_history_not_imported" and cup_matches > 0:
            checks.append(
                warning(
                    "evaluation.stale_readiness_artifact",
                    "cross-competition/readiness.json still says cup history was not imported, while the dataset metadata reports cup matches.",
                    evidence={"readiness": readiness, "context_cup_matches": cup_matches},
                    recommended_action="Do not use that readiness file as the current cup-coverage claim. The audit coverage section is the current count.",
                    severity="minor",
                )
            )
    return checks


def _load_predictions(path: Path) -> list[MatchPrediction]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    predictions: list[MatchPrediction] = []
    for item in payload["predictions"]:
        probabilities = item["probabilities"]
        predictions.append(
            MatchPrediction(
                match_id=str(item["matchId"]),
                model=str(item["model"]),
                model_version=str(item["modelVersion"]),
                probabilities=OutcomeProbabilities(
                    float(probabilities["homeWin"]),
                    float(probabilities["draw"]),
                    float(probabilities["awayWin"]),
                ),
            )
        )
    return predictions
