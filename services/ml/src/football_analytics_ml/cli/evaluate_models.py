"""Score saved predictions again without refitting or retuning."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.build_dataset import REPO_ROOT
from football_analytics_ml.evaluation.metrics import evaluate_predictions
from football_analytics_ml.evaluation.reports import write_json
from football_analytics_ml.models.base import (
    DerivedMarkets,
    ExpectedGoals,
    MatchPrediction,
    OutcomeProbabilities,
    validate_outcome_probabilities,
)
from football_analytics_ml.training.configuration import load_training_config


def main(argv: list[str] | None = None) -> int:
    import argparse

    if argv is None:
        argv = sys.argv[1:]
    while argv and argv[0] == "--":
        argv = argv[1:]
    parser = argparse.ArgumentParser(description="Recompute metrics from saved model predictions.")
    parser.add_argument("--config", default="config/model-training.json")
    args = parser.parse_args(argv)
    config = load_training_config(_resolve(args.config))
    artifact_dir = _resolve(config.artifact_dir)
    dataset_path = _resolve(config.dataset_dir) / "training_dataset.parquet"
    if not dataset_path.is_file():
        print("No dataset file is available. Train the models first.", file=sys.stderr)
        return 2
    frame = pd.read_parquet(dataset_path)
    summaries = []
    for name in ("historical_baseline", "elo_baseline", "poisson", "dixon_coles"):
        for split_name in ("validation", "test"):
            path = artifact_dir / "predictions" / f"{name}_{split_name}.json"
            if not path.is_file():
                print(f"Missing predictions: {path}", file=sys.stderr)
                return 2
            payload = json.loads(path.read_text(encoding="utf-8"))
            predictions = [_from_dict(item) for item in payload["predictions"]]
            identifiers = {item.match_id for item in predictions}
            rows = frame.loc[frame["match_id"].astype(str).isin(identifiers)].copy()
            scored = evaluate_predictions(predictions, rows)
            summaries.append(
                {
                    "model": name,
                    "split": split_name,
                    "matches": scored["matches"],
                    "log_loss": scored["log_loss"],
                    "brier_score": scored["brier_score"],
                    "accuracy": scored["accuracy"],
                    "retuned": False,
                }
            )
            print(
                f"{name} {split_name}: matches {scored['matches']}, "
                f"log loss {scored['log_loss']:.6f}, Brier {scored['brier_score']:.6f}"
            )
    write_json(artifact_dir / "reports" / "evaluation_rerun.json", {"models": summaries, "parameters_changed": False})
    return 0


def _from_dict(payload: dict) -> MatchPrediction:
    probabilities = payload["probabilities"]
    expected = payload.get("expectedGoals")
    markets = payload.get("markets")
    return MatchPrediction(
        match_id=str(payload["matchId"]),
        model=str(payload["model"]),
        model_version=str(payload["modelVersion"]),
        probabilities=validate_outcome_probabilities(probabilities["homeWin"], probabilities["draw"], probabilities["awayWin"]),
        expected_goals=None if expected is None else ExpectedGoals(float(expected["home"]), float(expected["away"])),
        markets=(
            None
            if markets is None
            else DerivedMarkets(
                float(markets["over2_5"]),
                float(markets["under2_5"]),
                float(markets["bttsYes"]),
                float(markets["bttsNo"]),
            )
        ),
        observed_score_probability=(
            None if payload.get("observedScoreProbability") is None else float(payload["observedScoreProbability"])
        ),
    )


def _resolve(path: str) -> Path:
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (REPO_ROOT / candidate).resolve()


if __name__ == "__main__":
    raise SystemExit(main())
