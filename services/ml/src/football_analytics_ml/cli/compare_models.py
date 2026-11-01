"""Print the saved validation ranking."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from football_analytics_ml.cli.build_dataset import REPO_ROOT
from football_analytics_ml.evaluation.reports import comparison_markdown
from football_analytics_ml.training.configuration import load_training_config


def main(argv: list[str] | None = None) -> int:
    import argparse

    if argv is None:
        argv = sys.argv[1:]
    while argv and argv[0] == "--":
        argv = argv[1:]
    parser = argparse.ArgumentParser(description="Show the saved statistical model comparison.")
    parser.add_argument("--config", default="config/model-training.json")
    args = parser.parse_args(argv)
    config = load_training_config(_resolve(args.config))
    path = _resolve(config.artifact_dir) / "reports" / "comparison.json"
    if not path.is_file():
        print("No comparison report exists. Train the models first.", file=sys.stderr)
        return 2
    report = json.loads(path.read_text(encoding="utf-8"))
    print(comparison_markdown(report))
    return 0


def _resolve(path: str) -> Path:
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (REPO_ROOT / candidate).resolve()


if __name__ == "__main__":
    raise SystemExit(main())
