"""Read-only PostgreSQL access.

Prisma owns migrations. This module only runs SELECT statements. The connection
is opened with session characteristics ``READ ONLY``. The setting is committed
on connect, because a pool rollback would undo a ``SET`` made inside the
connection's first transaction. An accidental write is rejected by the database.
"""

import json
from collections.abc import Mapping
from datetime import datetime, timezone
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import Engine

from football_analytics_ml.data.schemas import (
    CompetitionRecord,
    MatchRecord,
    SeasonRecord,
    TeamMatchStatistic,
    TeamRecord,
    TeamSnapshotRecord,
)

TABLES = (
    "Competition",
    "Season",
    "Team",
    "Match",
    "MatchStatistics",
    "TeamStatisticsSnapshot",
    "OddsSnapshot",
    "PlayerMatchStatistics",
    "RawProviderRecord",
    "DataIngestionRun",
    "HistoricalImportCheckpoint",
    "HistoricalImportAttempt",
    "MatchObservation",
    "DeployedModel",
    "ProspectivePrediction",
    "ProspectiveOutcome",
)


def normalize_database_url(database_url: str) -> str:
    """Convert the Prisma URL into a SQLAlchemy psycopg URL.

    Prisma's ``schema`` query parameter is not a libpq option. The tables live
    in ``public``, which is on the default search path.
    """
    parts = urlsplit(database_url.strip())
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    query.pop("schema", None)
    scheme = parts.scheme
    if scheme in {"postgresql", "postgres"}:
        scheme = "postgresql+psycopg"
    return urlunsplit((scheme, parts.netloc, parts.path, urlencode(query), parts.fragment))


def create_read_only_engine(database_url: str) -> Engine:
    engine = create_engine(
        normalize_database_url(database_url),
        pool_pre_ping=True,
        connect_args={"application_name": "football-analytics-ml"},
    )

    @event.listens_for(engine, "connect")
    def _configure(dbapi_connection: object, connection_record: object) -> None:
        cursor = dbapi_connection.cursor()  # type: ignore[attr-defined]
        cursor.execute("SET TIME ZONE 'UTC'")
        # Commit the session default. A later pool rollback would otherwise
        # undo a SET that was issued inside the connection's first transaction.
        cursor.execute("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        cursor.close()
        dbapi_connection.commit()  # type: ignore[attr-defined]

    return engine


class FootballRepository:
    def __init__(self, engine: Engine) -> None:
        self.engine = engine

    def read_only_setting(self) -> str:
        with self.engine.connect() as connection:
            value = connection.execute(text("SHOW default_transaction_read_only")).scalar_one()
        return str(value)

    def table_counts(self) -> dict[str, int]:
        counts: dict[str, int] = {}
        with self.engine.connect() as connection:
            for table in TABLES:
                counts[table] = int(connection.execute(text(f'SELECT COUNT(*) FROM "{table}"')).scalar_one())
        return counts

    def list_competitions(self) -> list[CompetitionRecord]:
        sql = text(
            """
            SELECT id, name, country, type::text AS competition_type, category::text AS category
            FROM "Competition"
            ORDER BY name, country, id
            """
        )
        return [
            CompetitionRecord(
                competition_id=str(row["id"]),
                name=str(row["name"]),
                country=str(row["country"]),
                competition_type=str(row["competition_type"]),
                category=None if row["category"] is None else str(row["category"]),
            )
            for row in self._rows(sql, {})
        ]

    def list_seasons(self, competition_id: str) -> list[SeasonRecord]:
        sql = text(
            """
            SELECT id, "competitionId" AS competition_id, name, "startDate" AS start_date, "endDate" AS end_date
            FROM "Season"
            WHERE "competitionId" = :competition_id
            ORDER BY name, id
            """
        )
        return [
            SeasonRecord(
                season_id=str(row["id"]),
                competition_id=str(row["competition_id"]),
                name=str(row["name"]),
                start_date=_optional_utc(row["start_date"]),
                end_date=_optional_utc(row["end_date"]),
            )
            for row in self._rows(sql, {"competition_id": competition_id})
        ]

    def list_teams(self) -> list[TeamRecord]:
        sql = text('SELECT id, name FROM "Team" ORDER BY name, id')
        return [TeamRecord(team_id=str(row["id"]), name=str(row["name"])) for row in self._rows(sql, {})]

    def find_competition(self, name: str, country: str | None = None) -> CompetitionRecord:
        matches = [
            competition
            for competition in self.list_competitions()
            if competition.name == name and (country is None or competition.country == country)
        ]
        if not matches:
            available = ", ".join(f"{item.name} ({item.country})" for item in self.list_competitions()) or "none"
            raise LookupError(f"Competition {name!r} was not found. Available: {available}")
        if len(matches) > 1:
            choices = ", ".join(f"{item.name} ({item.country})" for item in matches)
            raise LookupError(f"More than one competition is named {name!r}. Pass --country. Matches: {choices}")
        return matches[0]

    def require_season(self, competition_id: str, season_name: str) -> SeasonRecord:
        seasons = self.list_seasons(competition_id)
        for season in seasons:
            if season.name == season_name:
                return season
        available = ", ".join(season.name for season in seasons) or "none"
        raise LookupError(f"Season {season_name!r} was not found. Available: {available}")

    def load_matches(self, competition_id: str) -> list[MatchRecord]:
        """All matches in one competition, including every season of that competition."""
        sql = text(
            """
            SELECT
              m.id AS match_id,
              c.id AS competition_id,
              c.name AS competition_name,
              s.id AS season_id,
              s.name AS season_name,
              m."homeTeamId" AS home_team_id,
              m."awayTeamId" AS away_team_id,
              ht.name AS home_team_name,
              at.name AS away_team_name,
              m."kickoffTime" AS kickoff_time,
              m."kickoffPrecision"::text AS kickoff_precision,
              m.status::text AS status,
              m."homeGoals" AS home_goals,
              m."awayGoals" AS away_goals,
              c.category::text AS competition_category,
              m."scoreSemantics"::text AS score_semantics,
              m."neutralVenue" AS neutral_venue,
              m."noHomeAway" AS no_home_away,
              m."extraTimeMinutes" AS extra_time_minutes
            FROM "Match" m
            JOIN "Season" s ON s.id = m."seasonId"
            JOIN "Competition" c ON c.id = s."competitionId"
            JOIN "Team" ht ON ht.id = m."homeTeamId"
            JOIN "Team" at ON at.id = m."awayTeamId"
            WHERE c.id = :competition_id
            ORDER BY m."kickoffTime" ASC, m.id ASC
            """
        )
        return [
            MatchRecord(
                match_id=str(row["match_id"]),
                competition_id=str(row["competition_id"]),
                competition_name=str(row["competition_name"]),
                season_id=str(row["season_id"]),
                season_name=str(row["season_name"]),
                home_team_id=str(row["home_team_id"]),
                away_team_id=str(row["away_team_id"]),
                home_team_name=str(row["home_team_name"]),
                away_team_name=str(row["away_team_name"]),
                kickoff_time=_required_utc(row["kickoff_time"]),
                kickoff_precision=str(row["kickoff_precision"]),
                status=str(row["status"]),
                home_goals=_optional_int(row["home_goals"]),
                away_goals=_optional_int(row["away_goals"]),
                competition_category=None if row["competition_category"] is None else str(row["competition_category"]),
                score_semantics=None if row["score_semantics"] is None else str(row["score_semantics"]),
                neutral_venue=None if row["neutral_venue"] is None else bool(row["neutral_venue"]),
                no_home_away=None if row["no_home_away"] is None else bool(row["no_home_away"]),
                extra_time_minutes=_optional_int(row["extra_time_minutes"]),
            )
            for row in self._rows(sql, {"competition_id": competition_id})
        ]

    def load_match_statistics(self, competition_id: str, provider: str) -> list[TeamMatchStatistic]:
        sql = text(
            """
            SELECT
              ms."matchId" AS match_id,
              ms."teamId" AS team_id,
              ds.identifier AS data_source_identifier,
              ms.shots AS shots,
              ms."shotsOnTarget" AS shots_on_target,
              ms.corners AS corners,
              ms."xG" AS xg,
              ms."xGA" AS xga
            FROM "MatchStatistics" ms
            JOIN "DataSource" ds ON ds.id = ms."dataSourceId"
            JOIN "Match" m ON m.id = ms."matchId"
            JOIN "Season" s ON s.id = m."seasonId"
            WHERE s."competitionId" = :competition_id
              AND ds.identifier = :provider
            ORDER BY ms."matchId" ASC, ms."teamId" ASC
            """
        )
        return [
            TeamMatchStatistic(
                match_id=str(row["match_id"]),
                team_id=str(row["team_id"]),
                data_source_identifier=str(row["data_source_identifier"]),
                shots=_optional_int(row["shots"]),
                shots_on_target=_optional_int(row["shots_on_target"]),
                corners=_optional_int(row["corners"]),
                xg=_optional_float(row["xg"]),
                xga=_optional_float(row["xga"]),
            )
            for row in self._rows(sql, {"competition_id": competition_id, "provider": provider})
        ]

    def load_team_snapshots(self, competition_id: str) -> list[TeamSnapshotRecord]:
        sql = text(
            """
            SELECT
              tss.id AS snapshot_id,
              tss."teamId" AS team_id,
              tss."seasonId" AS season_id,
              tss."asOf" AS as_of,
              tss."publishedAt" AS published_at,
              tss."fetchedAt" AS fetched_at,
              tss.availability::text AS availability,
              ds.identifier AS data_source_identifier,
              tss.statistics AS statistics
            FROM "TeamStatisticsSnapshot" tss
            JOIN "DataSource" ds ON ds.id = tss."dataSourceId"
            JOIN "Season" s ON s.id = tss."seasonId"
            WHERE s."competitionId" = :competition_id
            ORDER BY tss.id ASC
            """
        )
        return [
            TeamSnapshotRecord(
                snapshot_id=str(row["snapshot_id"]),
                team_id=str(row["team_id"]),
                season_id=str(row["season_id"]),
                as_of=_required_utc(row["as_of"]),
                published_at=_optional_utc(row["published_at"]),
                fetched_at=_required_utc(row["fetched_at"]),
                availability=str(row["availability"]),
                data_source_identifier=str(row["data_source_identifier"]),
                statistics=_json_object(row["statistics"]),
            )
            for row in self._rows(sql, {"competition_id": competition_id})
        ]

    def load_all_matches(self) -> list[MatchRecord]:
        sql = text(
            """
            SELECT
              m.id AS match_id,
              c.id AS competition_id,
              c.name AS competition_name,
              s.id AS season_id,
              s.name AS season_name,
              m."homeTeamId" AS home_team_id,
              m."awayTeamId" AS away_team_id,
              ht.name AS home_team_name,
              at.name AS away_team_name,
              m."kickoffTime" AS kickoff_time,
              m."kickoffPrecision"::text AS kickoff_precision,
              m.status::text AS status,
              m."homeGoals" AS home_goals,
              m."awayGoals" AS away_goals,
              c.category::text AS competition_category,
              m."scoreSemantics"::text AS score_semantics,
              m."neutralVenue" AS neutral_venue,
              m."noHomeAway" AS no_home_away,
              m."extraTimeMinutes" AS extra_time_minutes
            FROM "Match" m
            JOIN "Season" s ON s.id = m."seasonId"
            JOIN "Competition" c ON c.id = s."competitionId"
            JOIN "Team" ht ON ht.id = m."homeTeamId"
            JOIN "Team" at ON at.id = m."awayTeamId"
            ORDER BY m."kickoffTime" ASC, m.id ASC
            """
        )
        return [_match_record(row) for row in self._rows(sql, {})]

    def load_all_match_statistics(self, provider: str) -> list[TeamMatchStatistic]:
        sql = text(
            """
            SELECT
              ms."matchId" AS match_id,
              ms."teamId" AS team_id,
              ds.identifier AS data_source_identifier,
              ms.shots AS shots,
              ms."shotsOnTarget" AS shots_on_target,
              ms.corners AS corners,
              ms."xG" AS xg,
              ms."xGA" AS xga
            FROM "MatchStatistics" ms
            JOIN "DataSource" ds ON ds.id = ms."dataSourceId"
            WHERE ds.identifier = :provider
            ORDER BY ms."matchId" ASC, ms."teamId" ASC
            """
        )
        return [
            TeamMatchStatistic(
                match_id=str(row["match_id"]),
                team_id=str(row["team_id"]),
                data_source_identifier=str(row["data_source_identifier"]),
                shots=_optional_int(row["shots"]),
                shots_on_target=_optional_int(row["shots_on_target"]),
                corners=_optional_int(row["corners"]),
                xg=_optional_float(row["xg"]),
                xga=_optional_float(row["xga"]),
            )
            for row in self._rows(sql, {"provider": provider})
        ]

    def load_all_team_snapshots(self) -> list[TeamSnapshotRecord]:
        sql = text(
            """
            SELECT
              tss.id AS snapshot_id,
              tss."teamId" AS team_id,
              tss."seasonId" AS season_id,
              tss."asOf" AS as_of,
              tss."publishedAt" AS published_at,
              tss."fetchedAt" AS fetched_at,
              tss.availability::text AS availability,
              ds.identifier AS data_source_identifier,
              tss.statistics AS statistics
            FROM "TeamStatisticsSnapshot" tss
            JOIN "DataSource" ds ON ds.id = tss."dataSourceId"
            ORDER BY tss.id ASC
            """
        )
        return [
            TeamSnapshotRecord(
                snapshot_id=str(row["snapshot_id"]),
                team_id=str(row["team_id"]),
                season_id=str(row["season_id"]),
                as_of=_required_utc(row["as_of"]),
                published_at=_optional_utc(row["published_at"]),
                fetched_at=_required_utc(row["fetched_at"]),
                availability=str(row["availability"]),
                data_source_identifier=str(row["data_source_identifier"]),
                statistics=_json_object(row["statistics"]),
            )
            for row in self._rows(sql, {})
        ]

    def load_match_observations(self) -> list[dict[str, object]]:
        sql = text(
            """
            SELECT
              id,
              "matchId" AS match_id,
              "eventTime" AS event_time,
              "publishedAt" AS published_at,
              "fetchedAt" AS fetched_at,
              "firstObservedAt" AS first_observed_at,
              status::text AS status,
              "homeGoals" AS home_goals,
              "awayGoals" AS away_goals
            FROM "MatchObservation"
            ORDER BY "firstObservedAt" ASC, id ASC
            """
        )
        return [dict(row) for row in self._rows(sql, {})]

    def provenance(self, provider: str) -> dict[str, object]:
        run_sql = text(
            """
            SELECT r.id
            FROM "DataIngestionRun" r
            JOIN "DataSource" d ON d.id = r."dataSourceId"
            WHERE d.identifier = :provider
              AND r.status::text = 'SUCCEEDED'
            ORDER BY r."startedAt" DESC
            LIMIT 1
            """
        )
        raw_sql = text(
            """
            SELECT COUNT(*)
            FROM "RawProviderRecord" r
            JOIN "DataSource" d ON d.id = r."dataSourceId"
            WHERE d.identifier = :provider
            """
        )
        with self.engine.connect() as connection:
            run_id = connection.execute(run_sql, {"provider": provider}).scalar_one_or_none()
            raw_count = int(connection.execute(raw_sql, {"provider": provider}).scalar_one())
        return {
            "provider": provider,
            "latest_succeeded_ingestion_run_id": None if run_id is None else str(run_id),
            "raw_provider_record_count": raw_count,
        }

    def _rows(self, statement: object, parameters: Mapping[str, object]) -> list[Mapping[str, object]]:
        with self.engine.connect() as connection:
            return list(connection.execute(statement, parameters).mappings())


def _match_record(row: Mapping[str, object]) -> MatchRecord:
    return MatchRecord(
        match_id=str(row["match_id"]),
        competition_id=str(row["competition_id"]),
        competition_name=str(row["competition_name"]),
        season_id=str(row["season_id"]),
        season_name=str(row["season_name"]),
        home_team_id=str(row["home_team_id"]),
        away_team_id=str(row["away_team_id"]),
        home_team_name=str(row["home_team_name"]),
        away_team_name=str(row["away_team_name"]),
        kickoff_time=_required_utc(row["kickoff_time"]),
        kickoff_precision=str(row["kickoff_precision"]),
        status=str(row["status"]),
        home_goals=_optional_int(row["home_goals"]),
        away_goals=_optional_int(row["away_goals"]),
        competition_category=None if row["competition_category"] is None else str(row["competition_category"]),
        score_semantics=None if row["score_semantics"] is None else str(row["score_semantics"]),
        neutral_venue=None if row["neutral_venue"] is None else bool(row["neutral_venue"]),
        no_home_away=None if row["no_home_away"] is None else bool(row["no_home_away"]),
        extra_time_minutes=_optional_int(row["extra_time_minutes"]),
    )


def _required_utc(value: object) -> datetime:
    parsed = _optional_utc(value)
    if parsed is None:
        raise ValueError("Expected a timestamp")
    return parsed


def _optional_utc(value: object) -> datetime | None:
    if value is None:
        return None
    if not isinstance(value, datetime):
        raise TypeError(f"Expected a datetime, got {type(value).__name__}")
    if value.tzinfo is None:
        raise ValueError("Database timestamps must be timezone-aware")
    return value.astimezone(timezone.utc)


def _optional_int(value: object) -> int | None:
    if value is None:
        return None
    return int(value)  # type: ignore[arg-type]


def _optional_float(value: object) -> float | None:
    if value is None:
        return None
    return float(value)  # type: ignore[arg-type]


def _json_object(value: object) -> dict[str, object]:
    if isinstance(value, str):
        parsed = json.loads(value)
    else:
        parsed = value
    if not isinstance(parsed, dict):
        return {}
    return parsed
