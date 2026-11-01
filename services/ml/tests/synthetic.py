"""Synthetic matches for leakage tests. Scores are explicit; nothing is imputed."""

from datetime import datetime, timezone

from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.schemas import MatchRecord, TeamMatchStatistic, TeamSnapshotRecord
from football_analytics_ml.dataset.builder import TrainingDataset, build_training_dataset
from football_analytics_ml.features.history import TeamMatchView


def utc(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc)


def make_match(
    match_id: str,
    kickoff: str,
    home: str,
    away: str,
    home_goals: int | None = 0,
    away_goals: int | None = 0,
    *,
    status: str = "FINISHED",
    precision: str = "INSTANT",
    season_id: str = "s1",
    season_name: str = "2018/2019",
    competition_id: str = "c1",
    competition_name: str = "Premier League",
) -> MatchRecord:
    return MatchRecord(
        match_id=match_id,
        competition_id=competition_id,
        competition_name=competition_name,
        season_id=season_id,
        season_name=season_name,
        home_team_id=home,
        away_team_id=away,
        home_team_name=home,
        away_team_name=away,
        kickoff_time=utc(kickoff),
        kickoff_precision=precision,
        status=status,
        home_goals=home_goals,
        away_goals=away_goals,
    )


def make_stat(
    match_id: str,
    team_id: str,
    *,
    shots: int | None = None,
    shots_on_target: int | None = None,
    corners: int | None = None,
    xg: float | None = None,
    xga: float | None = None,
    provider: str = "footystats",
) -> TeamMatchStatistic:
    return TeamMatchStatistic(
        match_id=match_id,
        team_id=team_id,
        data_source_identifier=provider,
        shots=shots,
        shots_on_target=shots_on_target,
        corners=corners,
        xg=xg,
        xga=xga,
    )


def make_snapshot(
    snapshot_id: str,
    team_id: str,
    as_of: str,
    *,
    published_at: str | None,
    availability: str,
    ppg: float | None,
    season_id: str = "s1",
) -> TeamSnapshotRecord:
    statistics: dict[str, object] = {}
    if ppg is not None:
        statistics["preMatchOverallPpg"] = ppg
    return TeamSnapshotRecord(
        snapshot_id=snapshot_id,
        team_id=team_id,
        season_id=season_id,
        as_of=utc(as_of),
        published_at=None if published_at is None else utc(published_at),
        fetched_at=utc("2026-01-01T00:00:00Z"),
        availability=availability,
        data_source_identifier="footystats",
        statistics=statistics,
    )


def make_view(
    match_id: str,
    kickoff: str,
    *,
    is_home: bool,
    scored: int,
    conceded: int,
    shots: int | None = None,
    xg: float | None = None,
    xga: float | None = None,
) -> TeamMatchView:
    return TeamMatchView(
        match_id=match_id,
        competition_id="c1",
        season_id="s1",
        kickoff_time=utc(kickoff),
        is_home=is_home,
        goals_scored=scored,
        goals_conceded=conceded,
        shots=shots,
        xg=xg,
        xga=xga,
    )


def dataset_config(**overrides: object) -> DatasetConfig:
    values: dict[str, object] = {
        "cutoff_hours": 0.0,
        "result_availability_delay_hours": 0.0,
        "competition_scope": frozenset({"c1"}),
    }
    values.update(overrides)
    return DatasetConfig(**values)  # type: ignore[arg-type]


def build(
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic] | None = None,
    snapshots: list[TeamSnapshotRecord] | None = None,
    **overrides: object,
) -> TrainingDataset:
    return build_training_dataset(
        matches,
        statistics,
        snapshots,
        dataset_config(**overrides),
        generated_at=utc("2026-01-01T00:00:00Z"),
    )
