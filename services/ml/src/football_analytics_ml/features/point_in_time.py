"""Point-in-time rules for historical match rows.

Kickoff timestamps are usable as instants only when ``kickoff_precision`` is
``INSTANT``. ``DATE_ONLY`` and ``CLOCK_WITHOUT_ZONE`` are not prediction cutoffs
and are not evidence that a result was knowable at a particular UTC time.
"""

from datetime import datetime, timedelta

from football_analytics_ml.data.schemas import MatchRecord

AVAILABILITY_ASSUMPTION = (
    "Finished-match goals and MatchStatistics are treated as available at "
    "kickoff_time plus result_availability_delay_hours. That delay is a modeling "
    "assumption, not a recorded publication time. MatchStatistics have no "
    "publication timestamp. A TeamStatisticsSnapshot is usable only when "
    "availability is PUBLISHED and both publishedAt and asOf are strictly before "
    "the prediction cutoff. asOf alone is not availability. Unknown publication "
    "time is not treated as available."
)


def prediction_cutoff(kickoff_time: datetime, cutoff_hours: float) -> datetime:
    """Return the UTC instant ``cutoff_hours`` before kickoff."""
    _require_aware(kickoff_time, "kickoff_time")
    return kickoff_time - timedelta(hours=cutoff_hours)


def history_kickoff_limit(cutoff: datetime, delay_hours: float) -> datetime:
    """Prior kickoffs must be strictly earlier than this instant.

    A prior result is eligible when ``kickoff + delay < cutoff``, which is the
    same test as ``kickoff < cutoff - delay``.
    """
    _require_aware(cutoff, "cutoff")
    return cutoff - timedelta(hours=delay_hours)


def label_blocker(match: MatchRecord) -> str | None:
    """Reason this match cannot be a labeled row or a completed historical result.

    ``None`` means the match has a verified kickoff and a final score.
    """
    if match.kickoff_time.tzinfo is None:
        return "naive_kickoff"
    if match.home_team_id == match.away_team_id:
        return "same_team"
    if match.kickoff_precision != "INSTANT":
        return "unverified_kickoff"
    if match.status != "FINISHED":
        return "not_finished"
    if match.home_goals is None or match.away_goals is None:
        return "missing_result"
    if match.home_goals < 0 or match.away_goals < 0:
        return "invalid_score"
    return None


def match_result_label(home_goals: int, away_goals: int) -> str:
    if home_goals > away_goals:
        return "H"
    if home_goals < away_goals:
        return "A"
    return "D"


def _require_aware(value: datetime, name: str) -> None:
    if value.tzinfo is None:
        raise ValueError(f"{name} must be timezone-aware")
