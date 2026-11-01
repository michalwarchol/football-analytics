"""Rest and schedule density from eligible prior matches.

A team with no eligible prior match has null schedule features. That is missing
history inside the configured competition scope, not a claim that the team
played zero matches. Zero is used only when the team has at least one prior
eligible match and none of them fall in the requested window.

Prior matches must already carry a verified kickoff. This module does not infer
that a match was completed from an unverified timestamp.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta

from football_analytics_ml.features.history import TeamMatchView


@dataclass(frozen=True)
class ScheduleBlock:
    days_since_previous_match: float | None
    matches_last_7_days: int | None
    matches_last_14_days: int | None
    matches_last_30_days: int | None


def schedule_block(history: Sequence[TeamMatchView], kickoff_time: datetime) -> ScheduleBlock:
    if kickoff_time.tzinfo is None:
        raise ValueError("kickoff_time must be timezone-aware")
    if not history:
        return ScheduleBlock(None, None, None, None)
    previous = max(history, key=lambda match: (match.kickoff_time, match.match_id))
    if previous.kickoff_time.tzinfo is None:
        raise ValueError("historical kickoff_time must be timezone-aware")
    days = (kickoff_time - previous.kickoff_time).total_seconds() / 86400.0
    return ScheduleBlock(
        days_since_previous_match=days,
        matches_last_7_days=_count_within(history, kickoff_time, 7),
        matches_last_14_days=_count_within(history, kickoff_time, 14),
        matches_last_30_days=_count_within(history, kickoff_time, 30),
    )


def _count_within(history: Sequence[TeamMatchView], kickoff_time: datetime, days: int) -> int:
    start = kickoff_time - timedelta(days=days)
    return sum(start <= match.kickoff_time < kickoff_time for match in history)
