"""Descriptive correlations between offline player features and existing pre-match team features."""

from __future__ import annotations

import math
from collections.abc import Iterable

import pandas as pd

TEAM_FEATURE_CANDIDATES = (
    "home_elo",
    "away_elo",
    "elo_difference",
    "home_form_last_5",
    "away_form_last_5",
    "home_avg_goals_scored_last_5",
    "away_avg_goals_scored_last_5",
    "home_avg_goals_scored_last_10",
    "away_avg_goals_scored_last_10",
    "home_sample_count_last_10",
    "away_sample_count_last_10",
    "home_avg_goals_conceded_last_5",
    "away_avg_goals_conceded_last_5",
)

PLAYER_FEATURE_PREFIXES = ("home_", "away_", "diff_")
PLAYER_FEATURE_SUFFIXES = (
    "squad_goal_concentration",
    "squad_minutes_concentration",
    "top_scorer_goal_share",
    "top3_scorers_goal_share",
    "squad_depth",
    "squad_active_players",
)


def player_feature_names() -> list[str]:
    return [f"{prefix}{suffix}" for prefix in PLAYER_FEATURE_PREFIXES for suffix in PLAYER_FEATURE_SUFFIXES]


def correlate_player_features(
    rows: Iterable[dict[str, object]],
    team_features: pd.DataFrame,
    *,
    holdout_seasons: set[str],
    team_features_names: Iterable[str] | None = None,
    minimum_rows: int = 30,
) -> list[dict[str, object]]:
    names = list(team_features_names) if team_features_names is not None else list(TEAM_FEATURE_CANDIDATES)
    player = pd.DataFrame(list(rows))
    if player.empty or "matchId" not in player.columns:
        return []
    player = player.rename(columns={"matchId": "match_id"})
    if "seasonName" in player.columns:
        player = player[~player["seasonName"].isin(holdout_seasons)]
    keep = ["match_id", *[name for name in player_feature_names() if name in player.columns]]
    merged = player[keep].merge(team_features, on="match_id", how="inner")
    if "season_name" in merged.columns:
        merged = merged[~merged["season_name"].isin(holdout_seasons)]
    comparisons: list[dict[str, object]] = []
    available_team = [name for name in names if name in merged.columns]
    for player_name in player_feature_names():
        if player_name not in merged.columns:
            continue
        for team_name in available_team:
            pair = merged[[player_name, team_name]].apply(pd.to_numeric, errors="coerce").dropna()
            if len(pair) < minimum_rows:
                continue
            correlation = _pearson(pair[player_name].tolist(), pair[team_name].tolist())
            if correlation is None:
                continue
            comparisons.append(
                {
                    "playerFeature": player_name,
                    "teamFeature": team_name,
                    "pearson": correlation,
                    "rows": int(len(pair)),
                    "usedForFeatureSelection": False,
                }
            )
    comparisons.sort(key=lambda item: abs(float(item["pearson"])), reverse=True)
    return comparisons


def _pearson(left: list[float], right: list[float]) -> float | None:
    if len(left) != len(right) or len(left) < 3:
        return None
    count = float(len(left))
    sum_left = sum(left)
    sum_right = sum(right)
    sum_left_sq = sum(value * value for value in left)
    sum_right_sq = sum(value * value for value in right)
    sum_product = sum(x * y for x, y in zip(left, right, strict=True))
    numerator = count * sum_product - sum_left * sum_right
    denominator = math.sqrt((count * sum_left_sq - sum_left * sum_left) * (count * sum_right_sq - sum_right * sum_right))
    if denominator == 0:
        return None
    return numerator / denominator
