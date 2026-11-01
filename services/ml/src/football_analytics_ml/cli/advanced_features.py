"""Print the saved feature-importance report."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from football_analytics_ml.advanced.reporting import importance_markdown
from football_analytics_ml.cli.paths import ROOT


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Show development-validation feature importance.")
    parser.add_argument("--artifact-dir", default="services/ml/artifacts/advanced-ml")
    parser.add_argument("--top", type=int, default=10)
    args = parser.parse_args(_argv(argv))
    artifact_dir = _resolve(args.artifact_dir)
    path = artifact_dir / "reports" / "feature_importance.json"
    if not path.is_file():
        print("Feature importance has not been written. Train the advanced models first.", file=sys.stderr)
        return 2
    report = json.loads(path.read_text(encoding="utf-8"))
    markdown = importance_markdown(report)
    (artifact_dir / "reports" / "feature_importance.md").write_text(markdown, encoding="utf-8")
    for name, payload in report["models"].items():
        print(name)
        for item in payload["permutation"][: args.top]:
            print(f"  {item['feature']}: {item['mean_log_loss_increase']:.6f}")
        summed = payload["summed_permutation_increase"]
        print(
            "  cross-competition sum "
            f"{summed['cross_competition_features']:.6f}; "
            f"league sum {summed['league_features']:.6f}"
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
