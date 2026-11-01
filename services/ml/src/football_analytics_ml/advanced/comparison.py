"""Rank models on identical development fixtures.

Exposed seasons are attached to the table and are not part of the sort.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.advanced.scoring import per_match_log_loss
from football_analytics_ml.advanced.uncertainty import grouped_mean_interval
from football_analytics_ml.cli.paths import ML_ROOT
from football_analytics_ml.evaluation.calibration import calibration_report
from football_analytics_ml.evaluation.metrics import accuracy, multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities

PHASE3_MODELS = ("historical_baseline", "elo_baseline", "poisson", "dixon_coles")
CONTEXT_MODELS = ("context_logistic", "context_poisson", "context_dixon_coles")
PUBLISHED_TOLERANCE = 1e-6


def build_model_comparison(artifact_dir: Path, *, bootstrap_resamples: int, random_seed: int) -> dict[str, Any]:
    development = pd.read_parquet(artifact_dir / "predictions" / "development_validation.parquet")
    exposed = pd.read_parquet(artifact_dir / "predictions" / "exposed_retrospective.parquet")
    advanced_names = sorted(development["model_name"].astype(str).unique())
    common = _common_matches(development, advanced_names)
    rows: list[dict[str, Any]] = []
    losses: dict[str, np.ndarray] = {}
    ordered = development.loc[development["match_id"].astype(str).isin(common)].copy()
    ordered = ordered.sort_values(["match_id", "model_name"], kind="mergesort")
    anchor = ordered.loc[ordered["model_name"].eq(advanced_names[0])].sort_values("match_id", kind="mergesort")
    anchor_ids = anchor["match_id"].astype(str).tolist()
    for name in advanced_names:
        block = ordered.loc[ordered["model_name"].eq(name)].sort_values("match_id", kind="mergesort")
        if block["match_id"].astype(str).tolist() != anchor_ids:
            raise RuntimeError(f"{name} does not score the common development fixtures")
        rows.append(_advanced_row(name, block, exposed, artifact_dir))
        losses[name] = per_match_log_loss(_matrix(block), block["actual_result"])
    baseline_rows, baseline_losses, published_check = _baseline_rows(anchor, "validation", "development_validation")
    exposed_baseline, _, exposed_check = _baseline_rows(anchor, "test", "exposed_retrospective", reference_frame=_exposed_anchor(exposed, anchor_ids))
    for row, exposed_row in zip(baseline_rows, exposed_baseline, strict=True):
        row["exposed_retrospective_log_loss"] = exposed_row["log_loss"]
        row["exposed_retrospective_brier_score"] = exposed_row["brier_score"]
        row["exposed_retrospective_matches"] = exposed_row["matches"]
        row["exposed_retrospective_label"] = "EXPOSED RETROSPECTIVE EVALUATION"
    rows.extend(baseline_rows)
    losses.update(baseline_losses)
    context_rows, context_losses = _context_rows(anchor)
    rows.extend(context_rows)
    losses.update(context_losses)
    ranked = sorted(rows, key=lambda item: (float(item["validation_log_loss"]), float(item["validation_brier_score"]), str(item["model"])))
    for position, item in enumerate(ranked, start=1):
        item["validation_rank"] = position
    elo_loss = losses.get("elo_baseline")
    comparisons = []
    if elo_loss is not None:
        for name, loss in losses.items():
            if name == "elo_baseline":
                continue
            if len(loss) != len(elo_loss):
                continue
            difference = loss - elo_loss
            comparisons.append(
                {
                    "model": name,
                    "reference": "elo_baseline",
                    "mean_log_loss_difference": float(difference.mean()),
                    "month_blocks": grouped_mean_interval(
                        difference,
                        pd.to_datetime(anchor["kickoff_time"], utc=True).dt.strftime("%Y-%m"),
                        resamples=bootstrap_resamples,
                        seed=random_seed,
                    ),
                    "competition_blocks": grouped_mean_interval(
                        difference,
                        anchor["competition_name"],
                        resamples=bootstrap_resamples,
                        seed=random_seed + 1,
                    ),
                }
            )
    return {
        "ranking_metric": "development validation multiclass log loss, then multiclass Brier score",
        "accuracy_used_for_ranking": False,
        "exposed_seasons_used_for_ranking": False,
        "exposed_retrospective_label": "EXPOSED RETROSPECTIVE EVALUATION",
        "common_development_matches": len(anchor_ids),
        "development_season": "2023/2024",
        "probability_definition": "Home, draw, and away probabilities in that order. Advanced models in this table are uncalibrated.",
        "brier_score_definition": "mean over matches of the sum of squared errors across home win, draw, and away win; range [0, 2]",
        "published_baseline_cross_check": published_check,
        "published_exposed_cross_check": exposed_check,
        "models": ranked,
        "paired_differences_versus_elo": comparisons,
        "limitations": [
            "Probabilities are estimates. They are not a recommendation to bet and they are not a measure of profit.",
            "2024/2025 and 2025/2026 were already exposed. Their metrics are retrospective and were not used to choose a model.",
            "Result availability uses an assumed delay. It is not a provider publication time.",
            "A grouped interval that covers zero is not evidence of a reliable improvement.",
            "No model is required to outperform Elo.",
        ],
    }


def _advanced_row(name: str, block: pd.DataFrame, exposed: pd.DataFrame, artifact_dir: Path) -> dict[str, Any]:
    metrics = _metrics(block)
    exposed_block = exposed.loc[exposed["model_name"].eq(name)].sort_values(["season_name", "match_id"], kind="mergesort")
    exposed_metrics = _metrics(exposed_block)
    metadata_path = artifact_dir / "models" / name / "metadata.json"
    metadata = json.loads(metadata_path.read_text(encoding="utf-8")) if metadata_path.is_file() else {}
    return {
        "model": name,
        "family": str(metadata.get("algorithm", name.split("_")[0])),
        "dataset_variant": str(block["dataset_variant"].iloc[0]),
        "probability_label": str(block["probability_label"].iloc[0]),
        "validation_log_loss": metrics["log_loss"],
        "validation_brier_score": metrics["brier_score"],
        "validation_accuracy": metrics["accuracy"],
        "validation_matches": metrics["matches"],
        "validation_expected_calibration_error": metrics["expected_calibration_error"],
        "exposed_retrospective_log_loss": exposed_metrics["log_loss"],
        "exposed_retrospective_brier_score": exposed_metrics["brier_score"],
        "exposed_retrospective_matches": exposed_metrics["matches"],
        "exposed_retrospective_label": "EXPOSED RETROSPECTIVE EVALUATION",
        "trees": metadata.get("trees"),
        "feature_count": len(metadata.get("preprocessing", {}).get("output_columns", [])),
    }


def _baseline_rows(
    anchor: pd.DataFrame,
    run: str,
    role: str,
    reference_frame: pd.DataFrame | None = None,
) -> tuple[list[dict[str, Any]], dict[str, np.ndarray], list[dict[str, Any]]]:
    target = anchor if reference_frame is None else reference_frame
    ids = target["match_id"].astype(str).tolist()
    results = target["match_result"] if "match_result" in target.columns else target["actual_result"]
    published = _published_metrics(run)
    rows: list[dict[str, Any]] = []
    losses: dict[str, np.ndarray] = {}
    checks: list[dict[str, Any]] = []
    for name in PHASE3_MODELS:
        path = ML_ROOT / "artifacts" / "predictions" / f"{name}_{run}.json"
        payload = json.loads(path.read_text(encoding="utf-8"))
        by_id = {str(item["matchId"]): item for item in payload["predictions"]}
        missing = [match_id for match_id in ids if match_id not in by_id]
        if missing:
            raise RuntimeError(f"{name} {run} is missing {len(missing)} common fixtures")
        ordered = [by_id[match_id] for match_id in ids]
        matrix = np.asarray(
            [
                [item["probabilities"]["homeWin"], item["probabilities"]["draw"], item["probabilities"]["awayWin"]]
                for item in ordered
            ],
            dtype=float,
        )
        predictions = _predictions(ids, matrix, name)
        loss = multiclass_log_loss(predictions, results)
        brier = multiclass_brier_score(predictions, results)
        if run == "validation":
            losses[name] = per_match_log_loss(matrix, results)
        published_loss = published.get(name, {}).get("log_loss")
        if published_loss is not None and abs(float(published_loss) - float(loss["log_loss"])) > PUBLISHED_TOLERANCE:
            raise RuntimeError(
                f"{name} {role} log loss {loss['log_loss']} does not match the published value {published_loss}"
            )
        checks.append(
            {
                "model": name,
                "run": role,
                "recomputed_log_loss": loss["log_loss"],
                "published_log_loss": published_loss,
                "matches": int(len(ids)),
            }
        )
        if role == "development_validation":
            rows.append(
                {
                    "model": name,
                    "family": "statistical_baseline",
                    "dataset_variant": "phase3_league",
                    "probability_label": "model_output",
                    "validation_log_loss": loss["log_loss"],
                    "validation_brier_score": brier,
                    "validation_accuracy": accuracy(predictions, results),
                    "validation_matches": int(len(ids)),
                    "validation_expected_calibration_error": _ece(predictions, results),
                    "trees": None,
                    "feature_count": None,
                }
            )
        else:
            rows.append({"model": name, "log_loss": loss["log_loss"], "brier_score": brier, "matches": int(len(ids))})
    return rows, losses, checks


def _context_rows(anchor: pd.DataFrame) -> tuple[list[dict[str, Any]], dict[str, np.ndarray]]:
    path = ML_ROOT / "artifacts" / "cross-competition" / "predictions" / "match_predictions.parquet"
    if not path.is_file():
        return [], {}
    ledger = pd.read_parquet(path)
    ids = anchor["match_id"].astype(str).tolist()
    results = anchor["actual_result"] if "actual_result" in anchor.columns else anchor["match_result"]
    rows: list[dict[str, Any]] = []
    losses: dict[str, np.ndarray] = {}
    for name in CONTEXT_MODELS:
        block = ledger.loc[ledger["model_name"].eq(name) & ledger["evaluation_run"].eq("development_validation")]
        by_id = {str(row.match_id): row for row in block.itertuples(index=False)}
        missing = [match_id for match_id in ids if match_id not in by_id]
        if missing:
            raise RuntimeError(f"{name} is missing {len(missing)} development fixtures")
        matrix = np.asarray(
            [
                [by_id[match_id].home_win_probability, by_id[match_id].draw_probability, by_id[match_id].away_win_probability]
                for match_id in ids
            ],
            dtype=float,
        )
        predictions = _predictions(ids, matrix, name)
        loss = multiclass_log_loss(predictions, results)
        losses[name] = per_match_log_loss(matrix, results)
        rows.append(
            {
                "model": name,
                "family": "context_statistical",
                "dataset_variant": "C",
                "probability_label": "model_output",
                "validation_log_loss": loss["log_loss"],
                "validation_brier_score": multiclass_brier_score(predictions, results),
                "validation_accuracy": accuracy(predictions, results),
                "validation_matches": int(len(ids)),
                "validation_expected_calibration_error": _ece(predictions, results),
                "exposed_retrospective_log_loss": None,
                "exposed_retrospective_brier_score": None,
                "exposed_retrospective_matches": 0,
                "exposed_retrospective_label": "not scored; context export is development validation only",
                "trees": None,
                "feature_count": None,
            }
        )
    return rows, losses


def _metrics(block: pd.DataFrame) -> dict[str, float | int | dict[str, float]]:
    predictions = _predictions(block["match_id"].astype(str).tolist(), _matrix(block), str(block["model_name"].iloc[0]))
    results = block["actual_result"]
    loss = multiclass_log_loss(predictions, results)
    return {
        "matches": int(len(block)),
        "log_loss": loss["log_loss"],
        "brier_score": multiclass_brier_score(predictions, results),
        "accuracy": accuracy(predictions, results),
        "expected_calibration_error": _ece(predictions, results),
    }


def _ece(predictions: list[MatchPrediction], results: pd.Series) -> dict[str, float]:
    report = calibration_report(predictions, results)
    return {label: float(report[label]["expected_calibration_error"]) for label in ("H", "D", "A")}


def _matrix(block: pd.DataFrame) -> np.ndarray:
    return np.asarray(
        [block["home_win_probability"], block["draw_probability"], block["away_win_probability"]],
        dtype=float,
    ).T


def _predictions(match_ids: list[str], matrix: np.ndarray, model: str) -> list[MatchPrediction]:
    return [
        MatchPrediction(
            match_id=match_id,
            model=model,
            model_version="comparison",
            probabilities=OutcomeProbabilities(float(row[0]), float(row[1]), float(row[2])),
        )
        for match_id, row in zip(match_ids, matrix, strict=True)
    ]


def _common_matches(frame: pd.DataFrame, names: list[str]) -> set[str]:
    sets = [set(frame.loc[frame["model_name"].eq(name), "match_id"].astype(str)) for name in names]
    common = set.intersection(*sets) if sets else set()
    if not common:
        raise RuntimeError("advanced models have no common development fixtures")
    return common


def _exposed_anchor(exposed: pd.DataFrame, development_ids: list[str]) -> pd.DataFrame:
    del development_ids
    names = exposed["model_name"].astype(str).unique().tolist()
    first = exposed.loc[exposed["model_name"].eq(names[0])].sort_values(["season_name", "match_id"], kind="mergesort")
    return first


def _published_metrics(run: str) -> dict[str, dict[str, float]]:
    path = ML_ROOT / "artifacts" / "reports" / "comparison.json"
    if not path.is_file() or run not in {"validation", "test"}:
        return {}
    payload = json.loads(path.read_text(encoding="utf-8"))
    key = "validation_log_loss" if run == "validation" else "test_log_loss"
    return {str(item["model"]): {"log_loss": float(item[key])} for item in payload["models"] if key in item}
