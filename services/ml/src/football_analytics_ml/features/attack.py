"""Attacking rates and historical home scoring.

Expected goals are read from the single provider already attached to each
history row. This module does not combine providers.
"""

from collections.abc import Sequence

from football_analytics_ml.features.history import TeamMatchView
from football_analytics_ml.features.rolling import RollingStats, rolling_stats


def average_goals_scored(history: Sequence[TeamMatchView], window: int | None = 5) -> tuple[float | None, int]:
    stats = rolling_stats(history, window)
    return stats.avg_goals_scored, stats.matches


def average_shots(history: Sequence[TeamMatchView], window: int | None = 5) -> tuple[float | None, int]:
    stats = rolling_stats(history, window)
    return stats.avg_shots, stats.shots_sample_count


def average_xg(history: Sequence[TeamMatchView], window: int | None = 5) -> tuple[float | None, int]:
    stats = rolling_stats(history, window)
    return stats.avg_xg, stats.xg_sample_count


def home_attack_profile(history: Sequence[TeamMatchView]) -> RollingStats:
    """All eligible matches this team played at home before the cutoff."""
    return rolling_stats([match for match in history if match.is_home], None)


def away_attack_profile(history: Sequence[TeamMatchView]) -> RollingStats:
    """All eligible matches this team played away before the cutoff."""
    return rolling_stats([match for match in history if not match.is_home], None)
