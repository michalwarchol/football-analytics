"""Build a point-in-time training dataset from the local PostgreSQL database.

Relative ``--output`` paths are resolved from the repository root. The command
does not import provider data and does not require an API key.
"""

import os
import sys
from pathlib import Path

from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine
from football_analytics_ml.dataset.builder import build_training_dataset
from football_analytics_ml.dataset.export import export_quality_report, export_training_dataset
from football_analytics_ml.dataset.quality import format_quality_summary

def _repo_root() -> Path:
    for parent in Path(__file__).resolve().parents:
        if (parent / "pnpm-workspace.yaml").is_file() and (parent / "services" / "ml").is_dir():
            return parent
    raise RuntimeError("Could not find the football-analytics repository root")


REPO_ROOT = _repo_root()
ML_ROOT = REPO_ROOT / "services" / "ml"
DEFAULT_OUTPUT = ML_ROOT / "data" / "processed"


def main(argv: list[str] | None = None) -> int:
    import argparse

    if argv is None:
        argv = sys.argv[1:]
    # pnpm forwards the "--" separator into the Python process.
    while argv and argv[0] == "--":
        argv = argv[1:]

    parser = argparse.ArgumentParser(description="Build a point-in-time historical training dataset.")
    parser.add_argument("--competition", required=True, help="Competition name, for example 'Premier League'.")
    parser.add_argument("--country", default=None, help="Required only when two competitions share a name.")
    parser.add_argument("--season", default=None, help="Season name to label, for example '2018/2019'. Other seasons in the competition stay available as history.")
    parser.add_argument("--cutoff-hours", type=float, default=24.0)
    parser.add_argument("--result-delay-hours", type=float, default=3.0)
    parser.add_argument("--statistics-provider", default="footystats")
    parser.add_argument("--elo-initial", type=float, default=1500.0)
    parser.add_argument("--elo-k", type=float, default=20.0)
    parser.add_argument("--elo-home-advantage", type=float, default=100.0)
    parser.add_argument("--elo-offseason-regression", type=float, default=0.0)
    parser.add_argument("--output", default=None, help="Directory for Parquet and JSON. Relative paths start at the repository root.")
    parser.add_argument("--database-url", default=None, help="Defaults to DATABASE_URL from the environment or the repository .env file.")
    args = parser.parse_args(argv)

    _load_env(REPO_ROOT / ".env")
    database_url = args.database_url or os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set. Copy .env.example to .env and start PostgreSQL.", file=sys.stderr)
        return 2

    output = _resolve_output(args.output)
    try:
        engine = create_read_only_engine(database_url)
        repository = FootballRepository(engine)
        read_only = repository.read_only_setting()
        if read_only != "on":
            print(f"PostgreSQL session is not read-only (default_transaction_read_only={read_only}).", file=sys.stderr)
            return 2
        counts_before = repository.table_counts()
        competition = repository.find_competition(args.competition, args.country)
        if args.season:
            repository.require_season(competition.competition_id, args.season)
        matches = repository.load_matches(competition.competition_id)
        statistics = repository.load_match_statistics(competition.competition_id, args.statistics_provider)
        snapshots = repository.load_team_snapshots(competition.competition_id)
        provenance = repository.provenance(args.statistics_provider)
        config = DatasetConfig(
            cutoff_hours=args.cutoff_hours,
            result_availability_delay_hours=args.result_delay_hours,
            statistics_provider=args.statistics_provider,
            elo_initial_rating=args.elo_initial,
            elo_k_factor=args.elo_k,
            elo_home_advantage=args.elo_home_advantage,
            elo_offseason_regression=args.elo_offseason_regression,
            competition_scope=frozenset({competition.competition_id}),
            export_season_names=None if args.season is None else frozenset({args.season}),
        )
        dataset = build_training_dataset(
            matches,
            statistics,
            snapshots,
            config,
            source={
                "storage": "postgresql",
                "competition_name": competition.name,
                "competition_country": competition.country,
                "season_name": args.season,
                "read_only": True,
                **provenance,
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
    unchanged = counts_before == counts_after
    if dataset.passed and unchanged:
        paths = export_training_dataset(dataset.frame, dataset.metadata, dataset.quality, output)
        print(format_quality_summary(dataset.quality, dataset.metadata))
        print(f"Parquet: {paths.parquet_path}")
        print(f"Metadata: {paths.metadata_path}")
        print(f"Quality report: {paths.quality_path}")
        return 0

    report_path = export_quality_report(dataset.quality, output)
    print(format_quality_summary(dataset.quality, dataset.metadata), file=sys.stderr)
    print(f"Quality report: {report_path}", file=sys.stderr)
    if not unchanged:
        print("Source table counts changed during a read-only build.", file=sys.stderr)
    return 1


def _resolve_output(path: str | None) -> Path:
    if path is None:
        return DEFAULT_OUTPUT
    candidate = Path(path)
    if candidate.is_absolute():
        return candidate
    return (REPO_ROOT / candidate).resolve()


def _load_env(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, value = stripped.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def _redact(message: str) -> str:
    if "://" in message and "@" in message:
        return "database connection failed"
    return message


if __name__ == "__main__":
    raise SystemExit(main())
