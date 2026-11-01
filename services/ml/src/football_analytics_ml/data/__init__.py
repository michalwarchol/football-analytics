"""Read-only access to the Prisma-managed PostgreSQL database."""

from football_analytics_ml.data.repository import FootballRepository, create_read_only_engine, normalize_database_url
from football_analytics_ml.data.schemas import (
    CompetitionRecord,
    MatchRecord,
    SeasonRecord,
    TeamMatchStatistic,
    TeamRecord,
    TeamSnapshotRecord,
)

__all__ = [
    "CompetitionRecord",
    "FootballRepository",
    "MatchRecord",
    "SeasonRecord",
    "TeamMatchStatistic",
    "TeamRecord",
    "TeamSnapshotRecord",
    "create_read_only_engine",
    "normalize_database_url",
]
