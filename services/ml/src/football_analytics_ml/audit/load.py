"""Load the records the dataset builder already knows how to read."""

from __future__ import annotations

from dataclasses import dataclass, field

from football_analytics_ml.data.repository import FootballRepository
from football_analytics_ml.data.schemas import MatchRecord, TeamMatchStatistic, TeamSnapshotRecord
from football_analytics_ml.audit.sqlutil import scalar


@dataclass
class World:
    matches: list[MatchRecord] = field(default_factory=list)
    statistics: list[TeamMatchStatistic] = field(default_factory=list)
    snapshots: list[TeamSnapshotRecord] = field(default_factory=list)
    usable_published_snapshots: int = 0


def load_world(repository: FootballRepository, *, provider: str = "footystats") -> World:
    usable = int(
        scalar(
            repository.engine,
            """
            SELECT COUNT(*)
            FROM "TeamStatisticsSnapshot"
            WHERE availability::text = 'PUBLISHED' AND "publishedAt" IS NOT NULL
            """,
        )
    )
    matches: list[MatchRecord] = []
    statistics: list[TeamMatchStatistic] = []
    snapshots: list[TeamSnapshotRecord] = []
    for competition in repository.list_competitions():
        matches.extend(repository.load_matches(competition.competition_id))
        statistics.extend(repository.load_match_statistics(competition.competition_id, provider))
        if usable:
            snapshots.extend(repository.load_team_snapshots(competition.competition_id))
    return World(
        matches=matches,
        statistics=statistics,
        snapshots=snapshots,
        usable_published_snapshots=usable,
    )
