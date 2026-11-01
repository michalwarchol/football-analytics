"""Write the walk-forward ablation report for an existing full-context dataset."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.paths import ML_ROOT
from football_analytics_ml.evaluation.ablation import run_ablation

DEFAULT_DATASET = ML_ROOT / "data" / "processed" / "cross-competition"
DEFAULT_OUTPUT = ML_ROOT / "artifacts" / "cross-competition" / "ablation.json"


def main() -> None:
    dataset_dir = Path(os.environ.get("CROSS_COMPETITION_DATASET", DEFAULT_DATASET))
    output = Path(os.environ.get("CROSS_COMPETITION_ABLATION", DEFAULT_OUTPUT))
    metadata_path = dataset_dir / "dataset_metadata.json"
    if not metadata_path.exists():
        raise SystemExit("Cross-competition dataset metadata was not found")
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    if int(metadata.get("context_cup_matches", 0)) == 0:
        payload = {
            "status": "cup_history_not_imported",
            "predictive_improvement_claimed": False,
            "reason": "Ablation was not scored because the dataset contains no cup matches.",
        }
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(payload, indent=2))
        return
    frame = pd.read_parquet(dataset_dir / "variant_c_full_context.parquet")
    development = frame[~frame["season_name"].astype(str).isin({"2024/2025", "2025/2026"})].copy()
    report = run_ablation(development, min_train_seasons=4)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"output": str(output), "groups": [row["group"] for row in report["groups"]]}, indent=2))


if __name__ == "__main__":
    main()
