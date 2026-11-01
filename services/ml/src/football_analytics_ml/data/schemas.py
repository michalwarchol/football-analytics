"""In-memory records loaded from PostgreSQL.

These are not an ORM and do not own the database schema. Prisma remains the
only migration tool. Missing statistics stay None.
"""

from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class CompetitionRecord:
    competition_id: str
    name: str
    country: str
    competition_type: str
    category: str | None = None


@dataclass(frozen=True)
class SeasonRecord:
    season_id: str
    competition_id: str
    name: str
    start_date: datetime | None
    end_date: datetime | None


@dataclass(frozen=True)
class TeamRecord:
    team_id: str
    name: str


@dataclass(frozen=True)
class MatchRecord:
    match_id: str
    competition_id: str
    competition_name: str
    season_id: str
    season_name: str
    home_team_id: str
    away_team_id: str
    home_team_name: str
    away_team_name: str
    kickoff_time: datetime
    kickoff_precision: str
    status: str
    home_goals: int | None
    away_goals: int | None
    competition_category: str | None = None
    score_semantics: str | None = None
    neutral_venue: bool | None = None
    no_home_away: bool | None = None
    extra_time_minutes: int | None = None


@dataclass(frozen=True)
class TeamMatchStatistic:
    """Post-match statistics for one team from one provider.

    ``xg`` and ``xga`` are that provider's values only. Callers must not average
    them with another provider.
    """

    match_id: str
    team_id: str
    data_source_identifier: str
    shots: int | None
    shots_on_target: int | None
    corners: int | None
    xg: float | None
    xga: float | None


@dataclass(frozen=True)
class TeamSnapshotRecord:
    snapshot_id: str
    team_id: str
    season_id: str
    as_of: datetime
    published_at: datetime | None
    fetched_at: datetime
    availability: str
    data_source_identifier: str
    statistics: dict[str, object]
