from __future__ import annotations

from football_analytics_ml.features.registry import FEATURE_NAMES
from football_analytics_ml.player_features.correlations import correlate_player_features, player_feature_names


def test_player_features_stay_outside_the_production_registry() -> None:
    overlap = set(player_feature_names()).intersection(FEATURE_NAMES)
    assert overlap == set()


def test_correlations_skip_the_holdout_and_do_not_select_features() -> None:
    import pandas as pd

    rows = []
    team_rows = []
    for index in range(40):
        rows.append(
            {
                "matchId": f"m{index}",
                "seasonName": "2024/2025" if index < 5 else "2022/2023",
                "home_squad_depth": float(index),
                "away_squad_depth": float(index),
            }
        )
        team_rows.append({"match_id": f"m{index}", "season_name": "2024/2025" if index < 5 else "2022/2023", "home_elo": float(1000 + index)})
    comparisons = correlate_player_features(rows, pd.DataFrame(team_rows), holdout_seasons={"2024/2025", "2025/2026"}, team_features_names=["home_elo"], minimum_rows=30)
    matched = [item for item in comparisons if item["playerFeature"] == "home_squad_depth" and item["teamFeature"] == "home_elo"]
    assert matched
    assert matched[0]["rows"] == 35
    assert matched[0]["usedForFeatureSelection"] is False
