"""Train the statistical models described by the versioned configuration."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.build_dataset import REPO_ROOT, _load_env
from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine
from football_analytics_ml.dataset.builder import build_training_dataset
from football_analytics_ml.dataset.export import METADATA_NAME, PARQUET_NAME, QUALITY_NAME, export_training_dataset
from football_analytics_ml.training.configuration import TrainingConfig, load_training_config
from football_analytics_ml.training.pipeline import run_training


def main(argv: list[str] | None = None) -> int:
    import argparse
    import os

    if argv is None:
        argv = sys.argv[1:]
    while argv and argv[0] == "--":
        argv = argv[1:]
    parser = argparse.ArgumentParser(description="Train chronological statistical football models.")
    parser.add_argument("--config", default="config/model-training.json")
    parser.add_argument("--rebuild-dataset", action="store_true")
    args = parser.parse_args(argv)
    config_path = _resolve(args.config)
    config = load_training_config(config_path)
    if args.rebuild_dataset:
        config = _with_rebuild(config)
    _load_env(REPO_ROOT / ".env")
    database_url = os.environ.get("DATABASE_URL")
    frame, metadata, quality, counts_before, counts_after = _dataset(
        config,
        config.result_availability_delay_hours,
        _resolve(config.dataset_dir),
        database_url,
        config.rebuild_dataset,
    )
    sensitivity_frame = None
    sensitivity_metadata = None
    if config.sensitivity_delay_hours is not None and config.sensitivity_dataset_dir is not None:
        sensitivity_frame, sensitivity_metadata, _, _, _ = _dataset(
            config,
            config.sensitivity_delay_hours,
            _resolve(config.sensitivity_dataset_dir),
            database_url,
            config.rebuild_dataset,
        )
    artifact_dir = _resolve(config.artifact_dir)
    counts_after_training = _count_if_possible(database_url)[1]
    if counts_before is not None and counts_after_training != counts_before:
        print("Source table counts changed during training.", file=sys.stderr)
        return 1
    report = run_training(
        frame,
        metadata,
        quality,
        config,
        artifact_dir,
        sensitivity_frame=sensitivity_frame,
        sensitivity_metadata=sensitivity_metadata,
        source_counts_before=counts_before,
        source_counts_after=counts_after,
    )
    if report.get("status") == "insufficient_history":
        print(report["reason"])
        return 1
    finished_counts = _count_if_possible(database_url)[1]
    if counts_before is not None and finished_counts != counts_before:
        print("Source table counts changed during training.", file=sys.stderr)
        return 1
    print(f"Comparison: {artifact_dir / 'reports' / 'comparison.md'}")
    for item in report["models"]:
        print(
            f"{item['validation_rank']}. {item['model']}: "
            f"validation log loss {item['validation_log_loss']:.6f}, "
            f"Brier {item['validation_brier_score']:.6f}"
        )
    return 0


def _dataset(
    config: TrainingConfig,
    delay_hours: float,
    output: Path,
    database_url: str | None,
    rebuild: bool,
) -> tuple[pd.DataFrame, dict, dict, dict | None, dict | None]:
    if not rebuild and (output / PARQUET_NAME).is_file():
        metadata = json.loads((output / METADATA_NAME).read_text(encoding="utf-8"))
        stored_delay = float(metadata["availability_assumptions"]["result_availability_delay_hours"])
        if stored_delay == float(delay_hours):
            frame = pd.read_parquet(output / PARQUET_NAME)
            quality = json.loads((output / QUALITY_NAME).read_text(encoding="utf-8"))
            before, after = _count_if_possible(database_url)
            return frame, metadata, quality, before, after
    if not database_url:
        raise RuntimeError("DATABASE_URL is not set and no matching dataset file was found")
    engine = create_read_only_engine(database_url)
    repository = FootballRepository(engine)
    if repository.read_only_setting() != "on":
        raise RuntimeError("PostgreSQL session is not read-only")
    before = repository.table_counts()
    competitions = [repository.find_competition(name, country) for name, country in config.competitions]
    matches = []
    statistics = []
    snapshots = []
    for competition in competitions:
        matches.extend(repository.load_matches(competition.competition_id))
        statistics.extend(repository.load_match_statistics(competition.competition_id, config.statistics_provider))
        snapshots.extend(repository.load_team_snapshots(competition.competition_id))
    built_config = DatasetConfig(
        cutoff_hours=config.cutoff_hours,
        result_availability_delay_hours=delay_hours,
        statistics_provider=config.statistics_provider,
        competition_scope=frozenset(competition.competition_id for competition in competitions),
    ).validated()
    dataset = build_training_dataset(
        matches,
        statistics,
        snapshots,
        built_config,
        source={
            "storage": "postgresql",
            "read_only": True,
            "competitions": [
                {"name": competition.name, "country": competition.country, "id": competition.competition_id}
                for competition in competitions
            ],
            **repository.provenance(config.statistics_provider),
        },
    )
    after = repository.table_counts()
    if before != after:
        raise RuntimeError("source table counts changed while the dataset was built")
    if not dataset.passed:
        raise RuntimeError("dataset quality checks failed")
    export_training_dataset(dataset.frame, dataset.metadata, dataset.quality, output)
    return dataset.frame, dataset.metadata, dataset.quality, before, after


def _count_if_possible(database_url: str | None) -> tuple[dict | None, dict | None]:
    if not database_url:
        return None, None
    engine = create_read_only_engine(database_url)
    repository = FootballRepository(engine)
    if repository.read_only_setting() != "on":
        raise RuntimeError("PostgreSQL session is not read-only")
    before = repository.table_counts()
    after = repository.table_counts()
    return before, after


def _resolve(path: str) -> Path:
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (REPO_ROOT / candidate).resolve()


def _with_rebuild(config: TrainingConfig) -> TrainingConfig:
    payload = config.__dict__.copy()
    payload["rebuild_dataset"] = True
    return TrainingConfig(**payload)


if __name__ == "__main__":
    raise SystemExit(main())
