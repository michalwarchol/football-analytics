"""Run one audit scope and write the report files."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pandas as pd

from football_analytics_ml.audit.anomalies import audit_anomalies
from football_analytics_ml.audit.checks import Check, Status, exit_code, not_checked, render_summary, summarize, write_json
from football_analytics_ml.audit.coverage import audit_coverage
from football_analytics_ml.audit.database import audit_database
from football_analytics_ml.audit.datasets import audit_datasets
from football_analytics_ml.audit.evaluation import audit_evaluation
from football_analytics_ml.audit.features import audit_features
from football_analytics_ml.audit.leakage import audit_leakage
from football_analytics_ml.audit.load import World, load_world
from football_analytics_ml.audit.models import audit_models
from football_analytics_ml.audit.provenance import audit_provenance
from football_analytics_ml.audit.readiness import assess_readiness
from football_analytics_ml.audit.reproducibility import audit_dataset_reproducibility, audit_model_reproducibility
from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine

DATA_SECTIONS = frozenset({"database", "coverage", "datasets"})
FEATURE_SECTIONS = frozenset({"features", "leakage", "anomalies", "reproducibility_data"})
MODEL_SECTIONS = frozenset({"models", "evaluation", "reproducibility_models"})


@dataclass
class _Database:
    repository: FootballRepository | None
    error: str | None


def run_audit(scope: str, output: Path, root: Path | None = None) -> int:
    """Execute ``data``, ``features``, ``models``, or ``all`` and write reports."""
    if scope not in {"data", "features", "models", "all"}:
        raise ValueError(f"Unknown audit scope: {scope}")
    repository_root = root or ROOT
    output.mkdir(parents=True, exist_ok=True)
    selected = _selected(scope)
    print(f"Audit scope: {scope}", flush=True)
    database = _open_database(repository_root)
    checks: list[Check] = []
    documents: dict[str, dict[str, Any]] = {}
    frames: dict[str, pd.DataFrame] = {}
    metadata: dict[str, Any] = {}
    coverage_payload: dict[str, Any] = {}
    world: World | None = None
    counts_before = database.repository.table_counts() if database.repository is not None else None

    ml_root = repository_root / "services" / "ml"
    dataset_dir = ml_root / "data" / "processed" / "cross-competition"
    phase3_dataset = ml_root / "data" / "processed" / "model-dataset-delay-3h" / "training_dataset.parquet"
    delay_24h = ml_root / "data" / "processed" / "model-dataset-delay-24h" / "training_dataset.parquet"
    artifact_dir = ml_root / "artifacts"
    training_config = repository_root / "config" / "model-training.json"

    if "database" in selected:
        print("Checking database integrity", flush=True)
        found, payload = _database_section(database)
        checks.extend(found)
        documents["database_integrity"] = _document("database", found, payload)
    if "coverage" in selected:
        print("Checking coverage", flush=True)
        found, coverage_payload = _coverage_section(database)
        checks.extend(found)
        documents["data_coverage"] = _document("coverage", found, coverage_payload)
    if "datasets" in selected or "features" in selected or "anomalies" in selected or "reproducibility_data" in selected:
        world = _world(database, world)
    if "datasets" in selected:
        print("Checking dataset alignment", flush=True)
        if world is None:
            found = [not_checked("dataset.variants_present", database.error or "Database records are unavailable.", critical=True)]
            payload = {}
            frames = {}
        else:
            found, payload, frames = audit_datasets(world.matches, dataset_dir)
            metadata = dict(payload.get("metadata") or {})
        checks.extend(found)
        documents["dataset_alignment"] = _document("datasets", found, payload)
    if "features" in selected:
        print("Recalculating sample features", flush=True)
        frames, metadata = _ensure_frames(frames, metadata, dataset_dir)
        if world is None or not frames:
            found = [not_checked("features.recalculation", "Matches or dataset variants are unavailable.", critical=True)]
            payload = {}
        else:
            found, payload = audit_features(world, frames, metadata)
        checks.extend(found)
        feature_document = _document("features", found, payload)
    else:
        feature_document = None
    if "anomalies" in selected:
        print("Checking feature distributions", flush=True)
        frames, metadata = _ensure_frames(frames, metadata, dataset_dir)
        found, payload = audit_anomalies(frames.get("A"))
        checks.extend(found)
        if feature_document is None:
            feature_document = _document("features", found, payload)
        else:
            feature_document["anomalies"] = payload
            feature_document["checks"].extend(item.to_dict() for item in found)
    if feature_document is not None:
        documents["feature_validation"] = feature_document
    if "leakage" in selected:
        print("Checking temporal leakage", flush=True)
        three = pd.read_parquet(phase3_dataset) if phase3_dataset.is_file() else None
        day = pd.read_parquet(delay_24h) if delay_24h.is_file() else None
        found, payload = audit_leakage(three, day)
        checks.extend(found)
        documents["temporal_leakage"] = _document("leakage", found, payload)
    if "models" in selected:
        print("Checking model predictions", flush=True)
        found, payload = audit_models(artifact_dir)
        checks.extend(found)
        documents["model_validation"] = _document("models", found, payload)
    if "evaluation" in selected:
        print("Checking evaluation integrity", flush=True)
        found, payload = audit_evaluation(
            None if database.repository is None else database.repository.engine,
            phase3_dataset,
            artifact_dir,
            training_config,
            dataset_dir / "dataset_metadata.json",
        )
        checks.extend(found)
        documents["evaluation_integrity"] = _document("evaluation", found, payload)
    if "reproducibility_data" in selected:
        print("Rebuilding datasets in a temporary directory", flush=True)
        world = _world(database, world)
        frames, metadata = _ensure_frames(frames, metadata, dataset_dir)
        if world is None or not metadata:
            found = [not_checked("reproducibility.dataset", "The rebuild inputs are unavailable.", critical=True)]
            payload = {}
        else:
            found, payload = audit_dataset_reproducibility(world, dataset_dir, metadata)
        checks.extend(found)
        documents.setdefault("feature_validation", _document("features", [], {}))
        documents["feature_validation"].setdefault("reproducibility", payload)
        documents["feature_validation"]["checks"].extend(item.to_dict() for item in found)
    if "reproducibility_models" in selected:
        print("Reloading saved models", flush=True)
        found, payload = audit_model_reproducibility(phase3_dataset, artifact_dir)
        checks.extend(found)
        documents.setdefault("model_validation", _document("models", [], {}))
        documents["model_validation"].setdefault("reload", payload)
        documents["model_validation"]["checks"].extend(item.to_dict() for item in found)
    if database.repository is not None and counts_before is not None:
        counts_after = database.repository.table_counts()
        unchanged = counts_before == counts_after
        source_check = (
            Check(
                check_id="database.source_tables_unchanged",
                status=Status.PASS,
                severity="info",
                description="Source table counts were unchanged by the audit.",
                evidence={"before": counts_before, "after": counts_after},
            )
            if unchanged
            else Check(
                check_id="database.source_tables_unchanged",
                status=Status.FAIL,
                severity="critical",
                description="Source table counts changed during the audit.",
                critical=True,
                evidence={"before": counts_before, "after": counts_after},
                recommended_action="Stop and restore the database. The audit must not modify source rows.",
            )
        )
        checks.append(source_check)
        documents.setdefault("database_integrity", _document("database", [], {}))
        documents["database_integrity"]["checks"].append(source_check.to_dict())
        documents["database_integrity"]["source_table_counts"] = {"before": counts_before, "after": counts_after}

    if scope == "all":
        readiness = assess_readiness(checks, coverage_payload)
    else:
        readiness = {
            "league_only_phase_4": "NOT_CHECKED",
            "cross_competition_phase_4": "NOT_CHECKED",
            "reason": "Readiness is decided only by pnpm audit:all.",
        }
    documents["phase4_readiness"] = readiness
    provenance = audit_provenance(
        engine=None if database.repository is None else database.repository.engine,
        dataset_metadata_paths=[
            dataset_dir / "dataset_metadata.json",
            ml_root / "data" / "processed" / "model-dataset-delay-3h" / "dataset_metadata.json",
        ],
        model_dir=artifact_dir / "models",
    )
    for document in documents.values():
        document["provenance"] = provenance
    summary = {
        "scope": scope,
        "counts": summarize(checks),
        "exit_code": exit_code(checks),
        "checks": [item.to_dict() for item in checks],
        "readiness": readiness,
        "provenance": provenance,
        "severity_rules": {
            "FAIL": "Critical integrity failure. The process exits non-zero.",
            "WARNING": "Incomplete optional data, an exposed holdout, or a value that needs review.",
            "NOT_CHECKED": "The check did not run. It is never reported as PASS.",
            "critical_NOT_CHECKED": "A required input was missing. The process exits non-zero.",
        },
    }
    for name, document in documents.items():
        write_json(output / f"{name}.json", document)
    write_json(output / "audit_summary.json", summary)
    (output / "audit_summary.md").write_text(render_summary(scope, checks, output, provenance), encoding="utf-8")
    counts = summary["counts"]
    print(
        "\n".join(
            [
                f"Total: {counts['total']}",
                f"PASS: {counts['PASS']}",
                f"WARNING: {counts['WARNING']}",
                f"FAIL: {counts['FAIL']}",
                f"NOT_CHECKED: {counts['NOT_CHECKED']}",
                f"Reports: {output}",
            ]
        ),
        flush=True,
    )
    return int(summary["exit_code"])


def _selected(scope: str) -> frozenset[str]:
    if scope == "data":
        return DATA_SECTIONS
    if scope == "features":
        return FEATURE_SECTIONS
    if scope == "models":
        return MODEL_SECTIONS
    return DATA_SECTIONS | FEATURE_SECTIONS | MODEL_SECTIONS


def _open_database(root: Path) -> _Database:
    from football_analytics_ml.cli.build_dataset import _load_env

    _load_env(root / ".env")
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        return _Database(None, "DATABASE_URL is not set.")
    try:
        repository = FootballRepository(create_read_only_engine(database_url))
        if repository.read_only_setting() != "on":
            return _Database(None, "PostgreSQL session is not read-only.")
    except Exception as exc:
        return _Database(None, f"{type(exc).__name__}: database connection failed")
    return _Database(repository, None)


def _database_section(database: _Database) -> tuple[list[Check], dict[str, Any]]:
    if database.repository is None:
        return [not_checked("database.read_only", database.error or "Database is unavailable.", critical=True)], {}
    return audit_database(database.repository.engine)


def _coverage_section(database: _Database) -> tuple[list[Check], dict[str, Any]]:
    if database.repository is None:
        return [not_checked("coverage.league_expected_count", database.error or "Database is unavailable.", critical=True)], {}
    return audit_coverage(database.repository.engine)


def _world(database: _Database, world: World | None) -> World | None:
    if world is not None or database.repository is None:
        return world
    print("Loading matches, statistics, and snapshots", flush=True)
    return load_world(database.repository)


def _ensure_frames(
    frames: dict[str, pd.DataFrame], metadata: dict[str, Any], dataset_dir: Path
) -> tuple[dict[str, pd.DataFrame], dict[str, Any]]:
    if frames and metadata:
        return frames, metadata
    metadata_path = dataset_dir / "dataset_metadata.json"
    paths = {
        "A": dataset_dir / "variant_a_league_only.parquet",
        "B": dataset_dir / "variant_b_league_schedule.parquet",
        "C": dataset_dir / "variant_c_full_context.parquet",
    }
    if not metadata_path.is_file() or any(not path.is_file() for path in paths.values()):
        return frames, metadata
    loaded = {name: pd.read_parquet(path) for name, path in paths.items()}
    return loaded, json_metadata(metadata_path)


def json_metadata(path: Path) -> dict[str, Any]:
    import json

    payload = json.loads(path.read_text(encoding="utf-8"))
    return payload if isinstance(payload, dict) else {}


def _document(section: str, checks: list[Check], payload: dict[str, Any]) -> dict[str, Any]:
    return {"section": section, "checks": [item.to_dict() for item in checks], **payload}
