"""Build 3-hour, 12-hour, and 24-hour datasets beside the existing artifacts.

The command refuses to write into the Phase 3 dataset directories.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from football_analytics_ml.cli.build_dataset import _load_env, _redact
from football_analytics_ml.cli.paths import ROOT
from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine
from football_analytics_ml.dataset.builder import build_training_dataset
from football_analytics_ml.dataset.export import export_training_dataset
from football_analytics_ml.evaluation.availability import (
    ASSUMPTION,
    AVAILABILITY_DELAYS_HOURS,
    compare_availability_frames,
    elo_validation_metrics,
)
from football_analytics_ml.evaluation.reports import write_json

DEFAULT_OUTPUT = ROOT / "services" / "ml" / "data" / "processed" / "availability-sensitivity"
REPORT_PATH = ROOT / "services" / "ml" / "artifacts" / "reports" / "availability_sensitivity_3_12_24.json"
PROTECTED = {
    (ROOT / "services/ml/data/processed/model-dataset-delay-3h").resolve(),
    (ROOT / "services/ml/data/processed/model-dataset-delay-24h").resolve(),
    (ROOT / "services/ml/data/processed/cross-competition").resolve(),
    (ROOT / "services/ml/data/processed/historical").resolve(),
    (ROOT / "services/ml/artifacts/models").resolve(),
}


def main(argv: list[str] | None = None) -> int:
    import argparse

    if argv is None:
        argv = sys.argv[1:]
    parser = argparse.ArgumentParser(description="Compare 3, 12, and 24 hour result-availability assumptions.")
    parser.add_argument("--output", default=str(DEFAULT_OUTPUT))
    parser.add_argument("--report", default=str(REPORT_PATH))
    parser.add_argument("--database-url", default=None)
    args = parser.parse_args(argv)
    output = Path(args.output).resolve()
    report_path = Path(args.report).resolve()
    if output in PROTECTED or any(output.is_relative_to(protected) for protected in PROTECTED):
        print(f"Refusing to write availability datasets into {output}", file=sys.stderr)
        return 2
    _load_env(ROOT / ".env")
    database_url = args.database_url or os.environ.get("DATABASE_URL")
    if not database_url:
        print("DATABASE_URL is not set.", file=sys.stderr)
        return 2
    config_path = ROOT / "config" / "model-training.json"
    training = json.loads(config_path.read_text(encoding="utf-8"))
    try:
        repository = FootballRepository(create_read_only_engine(database_url))
        if repository.read_only_setting() != "on":
            print("PostgreSQL session is not read-only.", file=sys.stderr)
            return 2
        competitions = [
            repository.find_competition(item["name"], item.get("country"))
            for item in training["competitions"]
        ]
        matches = []
        statistics = []
        snapshots = []
        for competition in competitions:
            matches.extend(repository.load_matches(competition.competition_id))
            statistics.extend(repository.load_match_statistics(competition.competition_id, "footystats"))
            snapshots.extend(repository.load_team_snapshots(competition.competition_id))
        scope = frozenset(competition.competition_id for competition in competitions)
        frames = {}
        for delay in AVAILABILITY_DELAYS_HOURS:
            dataset = build_training_dataset(
                matches,
                statistics,
                snapshots,
                DatasetConfig(
                    cutoff_hours=float(training["dataset"]["cutoff_hours"]),
                    result_availability_delay_hours=delay,
                    statistics_provider="footystats",
                    competition_scope=scope,
                ),
                source={
                    "storage": "postgresql",
                    "purpose": "availability_sensitivity",
                    "result_availability_delay_hours": delay,
                    "overwrites_existing_model_datasets": False,
                    "assumption": ASSUMPTION,
                },
            )
            if not dataset.passed:
                print(f"Dataset quality failed for the {delay} hour delay.", file=sys.stderr)
                return 1
            destination = output / f"delay-{int(delay)}h"
            export_training_dataset(dataset.frame, dataset.metadata, dataset.quality, destination)
            frames[delay] = dataset.frame
            print(f"Wrote {len(dataset.frame)} rows to {destination}", flush=True)
        comparison = compare_availability_frames(frames)
        metrics = elo_validation_metrics(frames)
    except Exception as exc:
        print(f"Availability comparison failed: {type(exc).__name__}: {_redact(str(exc))}", file=sys.stderr)
        return 1
    payload = {
        "assumption": ASSUMPTION,
        "output_dir": str(output),
        "existing_datasets_preserved": [
            "services/ml/data/processed/model-dataset-delay-3h",
            "services/ml/data/processed/model-dataset-delay-24h",
            "services/ml/data/processed/cross-competition",
        ],
        "comparison": comparison,
        "elo_validation": metrics,
    }
    write_json(report_path, payload)
    print(f"Report: {report_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
