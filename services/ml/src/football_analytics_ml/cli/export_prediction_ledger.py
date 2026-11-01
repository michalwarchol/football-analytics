"""Export a Parquet prediction ledger from the saved JSON prediction files.

Model parameter files and the JSON predictions are left unchanged.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.paths import ML_ROOT, ROOT
from football_analytics_ml.evaluation.prediction_ledger import (
    compare_with_stored_reports,
    ledger_rows_from_prediction_files,
    recalculate_metrics,
    write_prediction_ledger,
)
from football_analytics_ml.evaluation.reports import write_json


def main(argv: list[str] | None = None) -> int:
    import argparse

    if argv is None:
        argv = sys.argv[1:]
    parser = argparse.ArgumentParser(description="Write a Parquet ledger of saved match predictions.")
    parser.add_argument("--dataset", default="services/ml/data/processed/model-dataset-delay-3h/training_dataset.parquet")
    parser.add_argument("--metadata", default="services/ml/data/processed/model-dataset-delay-3h/dataset_metadata.json")
    parser.add_argument("--predictions", default="services/ml/artifacts/predictions")
    parser.add_argument("--reports", default="services/ml/artifacts/reports")
    parser.add_argument("--output", default="services/ml/artifacts/predictions/match_predictions.parquet")
    args = parser.parse_args(argv)
    dataset_path = _resolve(args.dataset)
    metadata_path = _resolve(args.metadata)
    prediction_dir = _resolve(args.predictions)
    output = _resolve(args.output)
    if not dataset_path.is_file():
        print(f"Dataset is missing: {dataset_path}", file=sys.stderr)
        return 2
    metadata = json.loads(metadata_path.read_text(encoding="utf-8")) if metadata_path.is_file() else {}
    dataset_version = str(metadata.get("dataset_version") or "unknown")
    frame = pd.read_parquet(dataset_path)
    rows = ledger_rows_from_prediction_files(prediction_dir, frame, dataset_version=dataset_version)
    write_prediction_ledger(pd.DataFrame(rows), output)
    metrics = recalculate_metrics(pd.read_parquet(output))
    mismatches = compare_with_stored_reports(metrics, _resolve(args.reports))
    summary = {
        "output": str(output),
        "rows": len(rows),
        "dataset_version": dataset_version,
        "dataset_fingerprint": metadata.get("source_fingerprint"),
        "feature_schema_version": metadata.get("feature_schema_version"),
        "json_predictions_preserved": True,
        "model_artifacts_preserved": True,
        "recalculated_metrics": metrics,
        "metric_mismatches": mismatches,
    }
    write_json(output.with_suffix(".metrics.json"), summary)
    print(json.dumps({"rows": len(rows), "output": str(output), "metric_mismatches": len(mismatches)}, indent=2))
    return 1 if mismatches else 0


def _resolve(path: str) -> Path:
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (ROOT / candidate).resolve()


if __name__ == "__main__":
    raise SystemExit(main())
