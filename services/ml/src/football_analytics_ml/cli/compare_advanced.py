"""Rebuild the Phase 4 comparison from prediction ledgers."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from football_analytics_ml.advanced.comparison import build_model_comparison
from football_analytics_ml.advanced.jsonutil import json_ready
from football_analytics_ml.advanced.reporting import comparison_markdown
from football_analytics_ml.cli.paths import ROOT


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compare advanced models with the statistical baselines.")
    parser.add_argument("--artifact-dir", default="services/ml/artifacts/advanced-ml")
    args = parser.parse_args(_argv(argv))
    artifact_dir = _resolve(args.artifact_dir)
    config_path = artifact_dir / "experiment_config.json"
    if not config_path.is_file():
        print("Train the advanced models before comparing them.", file=sys.stderr)
        return 2
    config = json.loads(config_path.read_text(encoding="utf-8"))
    report = build_model_comparison(
        artifact_dir,
        bootstrap_resamples=int(config["bootstrap_resamples"]),
        random_seed=int(config["random_seed"]),
    )
    reports = artifact_dir / "reports"
    reports.mkdir(parents=True, exist_ok=True)
    (reports / "comparison.json").write_text(json.dumps(json_ready(report), indent=2) + "\n", encoding="utf-8")
    (reports / "comparison.md").write_text(comparison_markdown(report), encoding="utf-8")
    print(f"Comparison: {reports / 'comparison.md'}")
    for item in report["models"][:8]:
        print(f"{item['validation_rank']}. {item['model']}: {item['validation_log_loss']:.6f}")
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
