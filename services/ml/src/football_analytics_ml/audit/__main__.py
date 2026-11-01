"""Command line for the Phase 3.2 audit.

Examples:
  python -m football_analytics_ml.audit --scope data
  python -m football_analytics_ml.audit --scope features
  python -m football_analytics_ml.audit --scope models
  python -m football_analytics_ml.audit --scope all
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from football_analytics_ml.audit.runner import run_audit
from football_analytics_ml.cli.paths import ML_ROOT


def main(argv: list[str] | None = None) -> int:
    if argv is None:
        argv = sys.argv[1:]
    while argv and argv[0] == "--":
        argv = argv[1:]
    parser = argparse.ArgumentParser(description="Read-only data, feature, and model quality audit.")
    parser.add_argument("--scope", choices=("data", "features", "models", "all"), default="all")
    parser.add_argument(
        "--output",
        default=str(ML_ROOT / "artifacts" / "audit"),
        help="Directory for audit reports. Existing dataset and model artifacts are not written here.",
    )
    args = parser.parse_args(argv)
    return run_audit(args.scope, Path(args.output))


if __name__ == "__main__":
    raise SystemExit(main())
