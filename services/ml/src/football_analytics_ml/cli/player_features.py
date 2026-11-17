"""Write parquet and descriptive correlations for the offline player-feature matrix."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from football_analytics_ml.player_features.export import export_player_feature_tables


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Export offline player features. This command does not train a model.")
    parser.add_argument("--input", required=True, help="Directory containing features-exploratory.json and features-strict.json")
    parser.add_argument("--team-features", default="", help="Existing pre-match parquet used only for descriptive correlations")
    args = parser.parse_args(argv)
    directory = Path(args.input)
    team_features = Path(args.team_features) if args.team_features else None
    summary = export_player_feature_tables(directory, team_features)
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main())
