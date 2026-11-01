"""Build one dataset across several seasons and competitions.

The feature calculations are the same as ``build_dataset``. This command only
changes which competitions are loaded and where the files are written.
It does not call a provider API and it does not train a model.
"""

import json
import os
import sys
from datetime import date
from pathlib import Path

from football_analytics_ml.cli.build_dataset import REPO_ROOT, _load_env, _redact
from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine
from football_analytics_ml.dataset.builder import build_training_dataset
from football_analytics_ml.dataset.export import export_training_dataset
from football_analytics_ml.dataset.quality import format_quality_summary
from football_analytics_ml.dataset.splits import (
    infer_ongoing_season_names,
    reserve_recent_complete_seasons,
)

DEFAULT_OUTPUT = REPO_ROOT / "services" / "ml" / "data" / "processed" / "historical"


def main(argv: list[str] | None = None) -> int:
    import argparse

    if argv is None:
        argv = sys.argv[1:]
    while argv and argv[0] == "--":
        argv = argv[1:]

    parser = argparse.ArgumentParser(description="Build a multi-season, multi-competition point-in-time dataset.")
    parser.add_argument("--competition", action="append", required=True, help="Repeat for each competition. Other competitions stay out of scope.")
    parser.add_argument("--country", action="append", default=[], help="Optional country for each --competition, in the same order.")
    parser.add_argument("--season", action="append", default=[], help="Season names to label. Other loaded seasons of the selected competitions stay available as history.")
    parser.add_argument("--per-season", action="store_true", help="Also write one dataset per labeled season.")
    parser.add_argument("--holdout-complete-seasons", type=int, default=0, help="Reserve this many most recent completed seasons as the final test block.")
    parser.add_argument("--validation-seasons", type=int, default=1)
    parser.add_argument("--cutoff-hours", type=float, default=24.0)
    parser.add_argument("--result-delay-hours", type=float, default=3.0)
    parser.add_argument("--statistics-provider", default="footystats")
    parser.add_argument("--elo-initial", type=float, default=1500.0)
    parser.add_argument("--elo-k", type=float, default=20.0)
    parser.add_argument("--elo-home-advantage", type=float, default=100.0)
    parser.add_argument("--elo-offseason-regression", type=float, default=0.0)
    parser.add_argument("--output", default=None)
    parser.add_argument("--database-url", default=None)
    args = parser.parse_args(argv)

    if args.country and len(args.country) != len(args.competition):
        print("Pass one --country for every --competition, or omit --country.", file=sys.stderr)
        return 2

    _load_env(REPO_ROOT / ".env")
    database_url = args.database_url or os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2

    output = _resolve_output(args.output)
    export_seasons = frozenset(args.season) if args.season else None
    try:
        engine = create_read_only_engine(database_url)
        repository = FootballRepository(engine)
        if repository.read_only_setting() != "on":
            print("PostgreSQL session is not read-only.", file=sys.stderr)
            return 2
        counts_before = repository.table_counts()
        competitions = [
            repository.find_competition(name, args.country[index] if args.country else None)
            for index, name in enumerate(args.competition)
        ]
        matches = []
        statistics = []
        snapshots = []
        for competition in competitions:
            matches.extend(repository.load_matches(competition.competition_id))
            statistics.extend(repository.load_match_statistics(competition.competition_id, args.statistics_provider))
            snapshots.extend(repository.load_team_snapshots(competition.competition_id))
        if export_seasons is not None:
            present = {match.season_name for match in matches}
            missing = sorted(export_seasons - present)
            if missing:
                raise LookupError("Seasons were not found in the selected competitions: " + ", ".join(missing))
        config = _config(args, competitions, export_seasons)
        dataset = build_training_dataset(
            matches,
            statistics,
            snapshots,
            config,
            source={
                "storage": "postgresql",
                "competitions": [
                    {"name": competition.name, "country": competition.country, "id": competition.competition_id}
                    for competition in competitions
                ],
                "season_names": None if export_seasons is None else sorted(export_seasons),
                "read_only": True,
                **repository.provenance(args.statistics_provider),
            },
        )
        counts_after = repository.table_counts()
    except LookupError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"Dataset build failed: {type(exc).__name__}: {_redact(str(exc))}", file=sys.stderr)
        return 2

    dataset.quality["source_table_counts_before"] = counts_before
    dataset.quality["source_table_counts_after"] = counts_after
    dataset.quality["source_tables_unchanged"] = counts_before == counts_after
    if not dataset.passed or counts_before != counts_after:
        print(format_quality_summary(dataset.quality, dataset.metadata), file=sys.stderr)
        return 1

    paths = export_training_dataset(dataset.frame, dataset.metadata, dataset.quality, output)
    print(format_quality_summary(dataset.quality, dataset.metadata), flush=True)
    print(f"Parquet: {paths.parquet_path}", flush=True)
    if args.per_season:
        for season_name in sorted(set(dataset.frame["season_name"].astype(str))):
            season_config = _config(args, competitions, frozenset({season_name}))
            season_dataset = build_training_dataset(
                matches,
                statistics,
                snapshots,
                season_config,
                source=dataset.metadata.get("source") if isinstance(dataset.metadata.get("source"), dict) else None,
            )
            season_dir = output / _slug(season_name)
            season_paths = export_training_dataset(
                season_dataset.frame,
                season_dataset.metadata,
                season_dataset.quality,
                season_dir,
            )
            print(f"Season {season_name}: {season_paths.parquet_path}", flush=True)
    if args.holdout_complete_seasons:
        try:
            ongoing = infer_ongoing_season_names(dataset.frame["season_name"].astype(str).unique(), date.today())
            split = reserve_recent_complete_seasons(
                dataset.frame,
                test_seasons=args.holdout_complete_seasons,
                validation_seasons=args.validation_seasons,
                ongoing_season_names=ongoing,
            )
        except ValueError as exc:
            print(f"Season holdout was not written: {exc}", file=sys.stderr)
            print("The Parquet dataset was still written. A holdout needs a training season plus the requested validation and test seasons.", file=sys.stderr)
            return 2
        assignment = {
            "train_season_ids": sorted(set(split.train["season_id"].astype(str))),
            "validation_season_ids": sorted(set(split.validation["season_id"].astype(str))),
            "test_season_ids": sorted(set(split.test["season_id"].astype(str))),
            "ongoing_season_names_excluded": ongoing,
            "warning": split.warning,
            "preprocessing": "Not fitted. A later phase must fit preprocessing on training rows only.",
        }
        assignment_path = output / "season_split.json"
        assignment_path.write_text(json.dumps(assignment, indent=2) + "\n", encoding="utf-8")
        print(f"Season split: {assignment_path}", flush=True)
    return 0


def _config(args: object, competitions: list[object], export_seasons: frozenset[str] | None) -> DatasetConfig:
    return DatasetConfig(
        cutoff_hours=args.cutoff_hours,  # type: ignore[attr-defined]
        result_availability_delay_hours=args.result_delay_hours,  # type: ignore[attr-defined]
        statistics_provider=args.statistics_provider,  # type: ignore[attr-defined]
        elo_initial_rating=args.elo_initial,  # type: ignore[attr-defined]
        elo_k_factor=args.elo_k,  # type: ignore[attr-defined]
        elo_home_advantage=args.elo_home_advantage,  # type: ignore[attr-defined]
        elo_offseason_regression=args.elo_offseason_regression,  # type: ignore[attr-defined]
        competition_scope=frozenset(competition.competition_id for competition in competitions),  # type: ignore[attr-defined]
        export_season_names=export_seasons,
    )


def _resolve_output(path: str | None) -> Path:
    if path is None:
        return DEFAULT_OUTPUT
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (REPO_ROOT / candidate).resolve()


def _slug(value: str) -> str:
    return value.replace("/", "-").replace(" ", "-")


if __name__ == "__main__":
    raise SystemExit(main())
