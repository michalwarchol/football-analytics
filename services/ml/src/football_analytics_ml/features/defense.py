"""Defensive rates from the same cutoff-limited history as attacking rates."""

from collections.abc import Sequence

from football_analytics_ml.features.history import TeamMatchView
from football_analytics_ml.features.rolling import rolling_stats


def average_goals_conceded(history: Sequence[TeamMatchView], window: int | None = 5) -> tuple[float | None, int]:
    stats = rolling_stats(history, window)
    return stats.avg_goals_conceded, stats.matches


def average_xga(history: Sequence[TeamMatchView], window: int | None = 5) -> tuple[float | None, int]:
    stats = rolling_stats(history, window)
    return stats.avg_xga, stats.xga_sample_count
