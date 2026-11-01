"""Build league-only, schedule, and full-context datasets for the same targets."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pandas as pd

from football_analytics_ml.cli.paths import ML_ROOT
from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine
from football_analytics_ml.dataset.variants import DEFAULT_CONTEXT_CATEGORIES, CrossCompetitionConfig, build_dataset_variants

DEFAULT_OUTPUT = ML_ROOT / "data" / "processed" / "cross-competition"


def main() -> None:
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        raise SystemExit("DATABASE_URL is required")
    output = Path(os.environ.get("CROSS_COMPETITION_OUTPUT", DEFAULT_OUTPUT))
    engine = create_read_only_engine(database_url)
    repository = FootballRepository(engine)
    competitions = repository.list_competitions()
    targets = [item for item in competitions if item.category == "DOMESTIC_LEAGUE"]
    if not targets:
        raise SystemExit("No competitions are classified as DOMESTIC_LEAGUE")
    target_ids = frozenset(item.competition_id for item in targets)
    context_ids = [
        item.competition_id
        for item in competitions
        if item.category in DEFAULT_CONTEXT_CATEGORIES or item.competition_id in target_ids
    ]
    matches = []
    statistics = []
    snapshots = []
    for competition_id in context_ids:
        matches.extend(repository.load_matches(competition_id))
        statistics.extend(repository.load_match_statistics(competition_id, "footystats"))
        snapshots.extend(repository.load_team_snapshots(competition_id))
    variants = build_dataset_variants(
        matches,
        statistics,
        snapshots,
        CrossCompetitionConfig(target_competition_ids=target_ids),
    )
    output.mkdir(parents=True, exist_ok=True)
    variants.league_only.to_parquet(output / "variant_a_league_only.parquet", index=False)
    variants.league_schedule.to_parquet(output / "variant_b_league_schedule.parquet", index=False)
    variants.full_context.to_parquet(output / "variant_c_full_context.parquet", index=False)
    (output / "dataset_metadata.json").write_text(json.dumps(variants.metadata, indent=2) + "\n", encoding="utf-8")
    print(
        json.dumps(
            {
                "output": str(output),
                "rows": variants.metadata["rows"],
                "context_cup_matches": variants.metadata["context_cup_matches"],
                "aligned": variants.aligned,
                "fingerprint": variants.metadata["fingerprint"],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
