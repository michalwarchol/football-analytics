"""Export offline player-feature tables.

This module reads the research matrix and writes parquet plus descriptive
correlations. It does not train a model and it does not register production features.
"""

from __future__ import annotations

import json
from pathlib import Path

import pandas as pd

from football_analytics_ml.player_features.correlations import TEAM_FEATURE_CANDIDATES, correlate_player_features

HOLDOUT_SEASONS = ("2024/2025", "2025/2026")


def export_player_feature_tables(directory: Path, team_features: Path | None) -> dict[str, object]:
    exploratory = _read_rows(directory / "features-exploratory.json")
    strict = _read_rows(directory / "features-strict.json")
    exploratory_frame = pd.DataFrame(exploratory)
    strict_frame = pd.DataFrame(strict)
    exploratory_frame.to_parquet(directory / "features-exploratory.parquet", index=False)
    strict_frame.to_parquet(directory / "features-strict.parquet", index=False)
    correlations = _correlations(exploratory, team_features)
    (directory / "feature-correlations.json").write_text(json.dumps(correlations, indent=2) + "\n", encoding="utf-8")
    return {
        "exploratoryRows": int(len(exploratory_frame)),
        "strictRows": int(len(strict_frame)),
        "correlationStatus": correlations["status"],
        "modelsTrained": False,
    }


def _read_rows(path: Path) -> list[dict[str, object]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, list):
        raise RuntimeError(f"{path.name} is not a feature row list.")
    return [row for row in payload if isinstance(row, dict)]


def _correlations(rows: list[dict[str, object]], team_features: Path | None) -> dict[str, object]:
    base = {
        "predictivePerformanceClaimed": False,
        "featureSelectionTunedOnHoldout": False,
        "holdoutSeasonsExcluded": list(HOLDOUT_SEASONS),
        "modelsTrained": False,
        "note": "Pearson correlations are descriptive. They are not predictive performance and they are not a feature-selection step.",
    }
    if team_features is None or not team_features.is_file():
        return {**base, "status": "TEAM_FEATURE_PARQUET_MISSING", "comparisons": []}
    team = pd.read_parquet(team_features)
    comparisons = correlate_player_features(rows, team, holdout_seasons=set(HOLDOUT_SEASONS), team_features_names=TEAM_FEATURE_CANDIDATES)
    return {**base, "status": "DESCRIPTIVE_CORRELATIONS", "minimumRows": 30, "comparisons": comparisons}
