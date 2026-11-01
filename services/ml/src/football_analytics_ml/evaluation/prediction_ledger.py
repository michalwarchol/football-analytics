"""Per-match prediction ledger.

Existing JSON prediction files stay in place. This module writes a Parquet
ledger that can be scored again without refitting a model.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import pandas as pd

from football_analytics_ml.evaluation.metrics import evaluate_predictions
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities, validate_outcome_probabilities

LEDGER_COLUMNS = (
    "match_id",
    "model_name",
    "model_version",
    "dataset_version",
    "prediction_cutoff",
    "evaluation_fold",
    "evaluation_run",
    "actual_result",
    "home_win_probability",
    "draw_probability",
    "away_win_probability",
)
PROBABILITY_SUM_TOLERANCE = 1e-6


def predictions_frame(rows: list[dict[str, Any]]) -> pd.DataFrame:
    """Validate and return one row per prediction."""
    frame = pd.DataFrame(rows)
    missing = [column for column in LEDGER_COLUMNS if column not in frame.columns]
    if missing:
        raise ValueError("prediction ledger is missing columns: " + ", ".join(missing))
    frame = frame.loc[:, list(LEDGER_COLUMNS)].copy()
    if frame.empty:
        raise ValueError("prediction ledger has no rows")
    _require_probabilities(frame)
    identity = frame["model_name"].astype(str) + "|" + frame["evaluation_run"].astype(str) + "|" + frame["match_id"].astype(str)
    duplicated = identity.duplicated()
    if bool(duplicated.any()):
        sample = frame.loc[duplicated, ["model_name", "evaluation_run", "match_id"]].head(5).to_dict(orient="records")
        raise ValueError(f"duplicate predictions for model, run, and fixture: {sample}")
    return frame.reset_index(drop=True)


def write_prediction_ledger(frame: pd.DataFrame, path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    checked = predictions_frame(frame.to_dict(orient="records"))
    checked.to_parquet(path, index=False)
    return path


def recalculate_metrics(frame: pd.DataFrame) -> dict[str, dict[str, Any]]:
    """Score each model and evaluation run from the stored probability columns."""
    checked = predictions_frame(frame.to_dict(orient="records"))
    reports: dict[str, dict[str, Any]] = {}
    grouped = checked.groupby(["model_name", "evaluation_run"], sort=True)
    for (model_name, evaluation_run), group in grouped:
        ordered = group.reset_index(drop=True)
        predictions = [
            MatchPrediction(
                match_id=str(row.match_id),
                model=str(row.model_name),
                model_version=str(row.model_version),
                probabilities=OutcomeProbabilities(
                    float(row.home_win_probability),
                    float(row.draw_probability),
                    float(row.away_win_probability),
                ),
            )
            for row in ordered.itertuples(index=False)
        ]
        labels = pd.DataFrame(
            {
                "match_id": ordered["match_id"].astype(str),
                "match_result": ordered["actual_result"].astype(str),
            }
        )
        scored = evaluate_predictions(predictions, labels)
        reports[f"{model_name}:{evaluation_run}"] = {
            "model_name": str(model_name),
            "evaluation_run": str(evaluation_run),
            "matches": scored["matches"],
            "log_loss": scored["log_loss"],
            "brier_score": scored["brier_score"],
            "accuracy": scored["accuracy"],
        }
    return reports


def ledger_rows_from_prediction_files(
    prediction_dir: Path,
    dataset: pd.DataFrame,
    *,
    dataset_version: str,
    models: tuple[str, ...] = ("historical_baseline", "elo_baseline", "poisson", "dixon_coles"),
    runs: tuple[str, ...] = ("validation", "test", "walk_forward"),
) -> list[dict[str, Any]]:
    """Join saved JSON predictions to dataset labels. JSON files are not rewritten."""
    labels = dataset.set_index(dataset["match_id"].astype(str))
    rows: list[dict[str, Any]] = []
    for model in models:
        for run in runs:
            path = prediction_dir / f"{model}_{run}.json"
            if not path.is_file():
                continue
            payload = json.loads(path.read_text(encoding="utf-8"))
            for item in payload["predictions"]:
                match_id = str(item["matchId"])
                if match_id not in labels.index:
                    raise ValueError(f"{path.name} predicts {match_id}, which is not in the dataset")
                label = labels.loc[match_id]
                if isinstance(label, pd.DataFrame):
                    label = label.iloc[0]
                probabilities = item["probabilities"]
                fold = item.get("fold")
                evaluation_fold = run if fold is None else f"{run}:{fold}"
                rows.append(
                    {
                        "match_id": match_id,
                        "model_name": str(item["model"]),
                        "model_version": str(item["modelVersion"]),
                        "dataset_version": dataset_version,
                        "prediction_cutoff": str(item["predictionCutoff"]),
                        "evaluation_fold": evaluation_fold,
                        "evaluation_run": run,
                        "actual_result": str(label["match_result"]),
                        "home_win_probability": float(probabilities["homeWin"]),
                        "draw_probability": float(probabilities["draw"]),
                        "away_win_probability": float(probabilities["awayWin"]),
                    }
                )
    return rows


def compare_with_stored_reports(
    recalculated: dict[str, dict[str, Any]],
    reports_dir: Path,
    *,
    tolerance: float = 1e-8,
) -> list[dict[str, Any]]:
    """Return mismatches against validation and test blocks in the model reports."""
    mismatches: list[dict[str, Any]] = []
    for key, scored in recalculated.items():
        if scored["evaluation_run"] not in {"validation", "test"}:
            continue
        report_path = reports_dir / f"{scored['model_name']}.json"
        if not report_path.is_file():
            mismatches.append({"key": key, "issue": "missing_report"})
            continue
        report = json.loads(report_path.read_text(encoding="utf-8"))
        stored = report.get(scored["evaluation_run"]) or {}
        for metric in ("log_loss", "brier_score"):
            if metric not in stored:
                mismatches.append({"key": key, "issue": "missing_metric", "metric": metric})
                continue
            if abs(float(stored[metric]) - float(scored[metric])) > tolerance:
                mismatches.append(
                    {
                        "key": key,
                        "metric": metric,
                        "stored": stored[metric],
                        "recalculated": scored[metric],
                    }
                )
    return mismatches


def _require_probabilities(frame: pd.DataFrame) -> None:
    for row in frame.itertuples(index=False):
        home = float(row.home_win_probability)
        draw = float(row.draw_probability)
        away = float(row.away_win_probability)
        if not math.isfinite(home) or not math.isfinite(draw) or not math.isfinite(away):
            raise ValueError(f"non-finite probability for {row.match_id}")
        validate_outcome_probabilities(home, draw, away)
