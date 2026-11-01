"""Write a training frame, its metadata, and the quality report."""

import json
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

import pandas as pd

PARQUET_NAME = "training_dataset.parquet"
METADATA_NAME = "dataset_metadata.json"
QUALITY_NAME = "data_quality_report.json"


@dataclass(frozen=True)
class ExportPaths:
    parquet_path: Path
    metadata_path: Path
    quality_path: Path


def export_training_dataset(
    frame: pd.DataFrame,
    metadata: dict[str, object],
    quality: dict[str, object],
    output_dir: Path,
) -> ExportPaths:
    output_dir.mkdir(parents=True, exist_ok=True)
    paths = ExportPaths(
        parquet_path=output_dir / PARQUET_NAME,
        metadata_path=output_dir / METADATA_NAME,
        quality_path=output_dir / QUALITY_NAME,
    )
    frame.to_parquet(paths.parquet_path, index=False, engine="pyarrow")
    _write_json(paths.metadata_path, metadata)
    _write_json(paths.quality_path, quality)
    return paths


def export_quality_report(quality: dict[str, object], output_dir: Path) -> Path:
    output_dir.mkdir(parents=True, exist_ok=True)
    path = output_dir / QUALITY_NAME
    _write_json(path, quality)
    return path


def _write_json(path: Path, payload: dict[str, object]) -> None:
    path.write_text(json.dumps(_json_ready(payload), indent=2, sort_keys=True, allow_nan=False) + "\n", encoding="utf-8")


def _json_ready(value: object) -> object:
    if isinstance(value, dict):
        return {str(key): _json_ready(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_ready(item) for item in value]
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, pd.Timestamp):
        return value.isoformat()
    if hasattr(value, "item"):
        return _json_ready(value.item())
    return value
