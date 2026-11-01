"""Train XGBoost and LightGBM on the aligned historical datasets."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from football_analytics_ml.advanced.config import load_advanced_config
from football_analytics_ml.advanced.experiment import run_experiment
from football_analytics_ml.cli.paths import ROOT


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train chronological XGBoost and LightGBM match models.")
    parser.add_argument("--config", default="config/advanced-ml.json")
    args = parser.parse_args(_argv(argv))
    config = load_advanced_config(_resolve(args.config))
    result = run_experiment(config, _resolve(config.artifact_dir))
    print(f"Artifacts: {result['output']}")
    for item in result["comparison"]["models"]:
        if item["family"] not in {"xgboost", "lightgbm"}:
            continue
        print(
            f"{item['validation_rank']}. {item['model']}: "
            f"development log loss {item['validation_log_loss']:.6f}, "
            f"Brier {item['validation_brier_score']:.6f}"
        )
    return 0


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
