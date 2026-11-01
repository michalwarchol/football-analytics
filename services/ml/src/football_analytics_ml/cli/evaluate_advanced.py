"""Recompute Phase 4 metrics from saved models and ledgers."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date
from pathlib import Path

import pandas as pd

from football_analytics_ml.advanced.artifacts import load_fitted_model, predictions_match
from football_analytics_ml.advanced.config import load_advanced_config
from football_analytics_ml.advanced.datasets import load_variants
from football_analytics_ml.advanced.protocol import protocol_frames
from football_analytics_ml.advanced.scoring import score_frame
from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.evaluation.metrics import multiclass_brier_score, multiclass_log_loss
from football_analytics_ml.models.base import MatchPrediction, OutcomeProbabilities


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate saved advanced models without retraining.")
    parser.add_argument("--artifact-dir", default="services/ml/artifacts/advanced-ml")
    args = parser.parse_args(_argv(argv))
    artifact_dir = _resolve(args.artifact_dir)
    config = load_advanced_config(artifact_dir / "experiment_config.json") if (artifact_dir / "experiment_config.json").is_file() else load_advanced_config(_resolve("config/advanced-ml.json"))
    frames, _metadata = load_variants(_resolve(config.dataset_dir))
    ledger = pd.read_parquet(artifact_dir / "predictions" / "development_validation.parquet")
    stored = json.loads((artifact_dir / "reports" / "validation_metrics.json").read_text(encoding="utf-8"))
    for name, payload in stored["models"].items():
        model, metadata = load_fitted_model(artifact_dir / "models" / name)
        variant = str(metadata["dataset_variant"])
        protocol = protocol_frames(frames[variant], config, date.today())
        ordered = protocol.validation.sort_values("match_id", kind="mergesort")
        probabilities = model.predict_proba(ordered)
        block = ledger.loc[ledger["model_name"].eq(name)].sort_values("match_id", kind="mergesort")
        if block["match_id"].astype(str).tolist() != ordered["match_id"].astype(str).tolist():
            print(f"{name} ledger fixtures do not match the development split", file=sys.stderr)
            return 1
        saved = _matrix(block)
        if not predictions_match(probabilities, saved, tolerance=1e-5):
            print(f"{name} reloaded predictions do not match the development ledger", file=sys.stderr)
            return 1
        scored = score_frame(
            model,
            ordered,
            model_name=name,
            model_version=str(metadata["model_version"]),
            minimum_segment_matches=config.minimum_segment_matches,
            probabilities=probabilities,
        )
        reference = payload["development_validation"]["log_loss"]
        if abs(scored["metrics"]["log_loss"] - reference) > 1e-6:
            print(f"{name} log loss changed from the stored report", file=sys.stderr)
            return 1
        predictions = [
            MatchPrediction(
                match_id=str(match_id),
                model=name,
                model_version=str(metadata["model_version"]),
                probabilities=OutcomeProbabilities(float(row[0]), float(row[1]), float(row[2])),
            )
            for match_id, row in zip(block["match_id"].astype(str), saved, strict=True)
        ]
        ledger_loss = multiclass_log_loss(predictions, block["actual_result"])["log_loss"]
        ledger_brier = multiclass_brier_score(predictions, block["actual_result"])
        if abs(ledger_loss - reference) > 1e-6 or abs(ledger_brier - payload["development_validation"]["brier_score"]) > 1e-6:
            print(f"{name} ledger metrics do not match the stored report", file=sys.stderr)
            return 1
        exposed = payload["exposed_retrospective"]
        print(
            f"{name}: development log loss {scored['metrics']['log_loss']:.6f}; "
            f"EXPOSED RETROSPECTIVE log loss {exposed['log_loss']:.6f}"
        )
    return 0


def _matrix(block: pd.DataFrame):
    import numpy as np

    return np.asarray(
        [block["home_win_probability"], block["draw_probability"], block["away_win_probability"]],
        dtype=float,
    ).T


def _resolve(path: str) -> Path:
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (ROOT / candidate).resolve()


def _argv(argv: list[str] | None) -> list[str]:
    values = list(sys.argv[1:] if argv is None else argv)
    while values and values[0] == "--":
        values = values[1:]
    return values


if __name__ == "__main__":
    raise SystemExit(main())
