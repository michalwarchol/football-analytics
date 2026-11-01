"""Identify the inputs an audit report was computed from."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import text
from sqlalchemy.engine import Engine

from football_analytics_ml.features.registry import DATASET_VERSION, FEATURE_SCHEMA_VERSION


def audit_provenance(
    *,
    engine: Engine | None,
    dataset_metadata_paths: list[Path],
    model_dir: Path | None,
) -> dict[str, Any]:
    datasets = []
    for path in dataset_metadata_paths:
        if not path.is_file():
            datasets.append({"path": str(path), "present": False})
            continue
        payload = json.loads(path.read_text(encoding="utf-8"))
        datasets.append(
            {
                "path": str(path),
                "present": True,
                "dataset_version": payload.get("dataset_version") or payload.get("league_dataset_version"),
                "feature_schema_version": payload.get("feature_schema_version") or payload.get("league_feature_schema_version"),
                "fingerprint": payload.get("source_fingerprint") or payload.get("fingerprint"),
                "generated_at": payload.get("generated_at"),
            }
        )
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "feature_schema_version": FEATURE_SCHEMA_VERSION,
        "dataset_version": DATASET_VERSION,
        "datasets": datasets,
        "database": database_fingerprint(engine),
        "model_artifacts": model_versions(model_dir) if model_dir is not None else {},
    }


def database_fingerprint(engine: Engine | None) -> dict[str, Any]:
    if engine is None:
        return {"available": False}
    with engine.connect() as connection:
        status_rows = list(
            connection.execute(
                text('SELECT status::text AS status, COUNT(*) AS matches FROM "Match" GROUP BY 1 ORDER BY 1')
            ).mappings()
        )
        semantics_rows = list(
            connection.execute(
                text(
                    """
                    SELECT COALESCE("scoreSemantics"::text, 'NULL') AS score_semantics, COUNT(*) AS matches
                    FROM "Match"
                    GROUP BY 1
                    ORDER BY 1
                    """
                )
            ).mappings()
        )
        latest = connection.execute(text('SELECT MAX("updatedAt") FROM "Match"')).scalar_one()
    summary = {
        "match_status_counts": {str(row["status"]): int(row["matches"]) for row in status_rows},
        "score_semantics_counts": {str(row["score_semantics"]): int(row["matches"]) for row in semantics_rows},
        "latest_match_update": None if latest is None else latest.isoformat(),
    }
    encoded = json.dumps(summary, sort_keys=True)
    return {"available": True, "sha256": hashlib.sha256(encoded.encode()).hexdigest(), **summary}


def model_versions(model_dir: Path) -> dict[str, Any]:
    versions: dict[str, str | None] = {}
    if not model_dir.is_dir():
        return {"directory": str(model_dir), "versions": versions}
    for path in sorted(model_dir.glob("*/model.json")):
        payload = json.loads(path.read_text(encoding="utf-8"))
        versions[path.parent.name] = None if payload.get("model_version") is None else str(payload.get("model_version"))
    return {"directory": str(model_dir), "versions": versions}
