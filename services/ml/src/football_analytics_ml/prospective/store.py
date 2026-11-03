"""Insert-only access to the prospective ledger.

Probability columns are not updated. PostgreSQL rejects that update. This
module uses a normal connection, separate from the read-only dataset engine.
"""

from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import IntegrityError

from football_analytics_ml.data.repository import normalize_database_url


def create_write_engine(database_url: str) -> Engine:
    engine = create_engine(
        normalize_database_url(database_url),
        pool_pre_ping=True,
        connect_args={"application_name": "football-analytics-prospective"},
    )

    @event.listens_for(engine, "connect")
    def _configure(dbapi_connection: object, connection_record: object) -> None:
        del connection_record
        cursor = dbapi_connection.cursor()  # type: ignore[attr-defined]
        cursor.execute("SET TIME ZONE 'UTC'")
        cursor.close()
        dbapi_connection.commit()  # type: ignore[attr-defined]

    return engine


def ensure_model(engine: Engine, model: dict[str, Any], *, frozen_at: datetime) -> str:
    with engine.begin() as connection:
        connection.execute(
            text(
                """
                INSERT INTO "DeployedModel" (
                  id, name, version, "artifactFingerprint", "featureSchemaVersion", "datasetVariant",
                  "trainingPeriod", hyperparameters, "artifactRelativePath", "sourceArtifactFingerprint", "frozenAt"
                )
                VALUES (
                  :id, :name, :version, :artifact, :schema_version, :variant,
                  CAST(:training AS jsonb), CAST(:hyperparameters AS jsonb), :path, :source, :frozen_at
                )
                ON CONFLICT (name, version) DO NOTHING
                """
            ),
            {
                "id": str(uuid.uuid4()),
                "name": model["name"],
                "version": model["version"],
                "artifact": model["artifact_fingerprint"],
                "schema_version": model["feature_schema_version"],
                "variant": model["dataset_variant"],
                "training": json.dumps(model["training_period"]),
                "hyperparameters": json.dumps(model["hyperparameters"]),
                "path": model["relative_dir"],
                "source": model["source_artifact_fingerprint"],
                "frozen_at": frozen_at,
            },
        )
        row = connection.execute(
            text(
                """
                SELECT id, "artifactFingerprint" AS fingerprint
                FROM "DeployedModel"
                WHERE name = :name AND version = :version
                """
            ),
            {"name": model["name"], "version": model["version"]},
        ).mappings().one()
    if str(row["fingerprint"]) != str(model["artifact_fingerprint"]):
        raise RuntimeError(
            f"Deployed model {model['name']} {model['version']} already exists with a different artifact fingerprint."
        )
    return str(row["id"])


def existing_predictions(engine: Engine, match_id: str, model_id: str) -> list[dict[str, Any]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                """
                SELECT id, "policyName" AS policy_name, "scheduledKickoffTime" AS scheduled_kickoff,
                       "recordStatus" AS record_status
                FROM "ProspectivePrediction"
                WHERE "matchId" = :match_id AND "deployedModelId" = :model_id
                """
            ),
            {"match_id": match_id, "model_id": model_id},
        ).mappings()
        return [dict(row) for row in rows]


def insert_prediction(engine: Engine, row: dict[str, Any]) -> str:
    prediction_id = str(row.get("id") or uuid.uuid4())
    with engine.begin() as connection:
        connection.execute(
            text(
                """
                INSERT INTO "ProspectivePrediction" (
                  id, "matchId", "deployedModelId", origin, "policyName", "leadTimeHours", "actualLeadHours",
                  "scheduledKickoffTime", "createdAt", "predictionCutoff", "featureSchemaVersion",
                  "featureSnapshotFingerprint", "featureSnapshot", provenance, "freshnessStatus",
                  "freshnessDetail", timing, "recordStatus", "homeWinProbability", "drawProbability",
                  "awayWinProbability", warnings
                )
                VALUES (
                  :id, :match_id, :model_id, 'PROSPECTIVE', :policy_name, :lead_hours, :actual_lead,
                  :kickoff, :created_at, :cutoff, :schema_version, :fingerprint,
                  CAST(:snapshot AS jsonb), CAST(:provenance AS jsonb), CAST(:freshness AS "FreshnessStatus"),
                  CAST(:freshness_detail AS jsonb), CAST(:timing AS "PredictionTiming"), 'ACTIVE', :home, :draw, :away,
                  CAST(:warnings AS jsonb)
                )
                """
            ),
            {
                "id": prediction_id,
                "match_id": row["match_id"],
                "model_id": row["model_id"],
                "policy_name": row["policy_name"],
                "lead_hours": row["lead_hours"],
                "actual_lead": row["actual_lead"],
                "kickoff": row["kickoff"],
                "created_at": row["created_at"],
                "cutoff": row["cutoff"],
                "schema_version": row["schema_version"],
                "fingerprint": row["fingerprint"],
                "snapshot": row["snapshot"],
                "provenance": row["provenance"],
                "freshness": row["freshness"],
                "freshness_detail": row["freshness_detail"],
                "timing": row["timing"],
                "home": row["home"],
                "draw": row["draw"],
                "away": row["away"],
                "warnings": row["warnings"],
            },
        )
    return prediction_id


def supersede(engine: Engine, prediction_id: str, superseded_by: str) -> None:
    with engine.begin() as connection:
        connection.execute(
            text(
                """
                UPDATE "ProspectivePrediction"
                SET "recordStatus" = 'SUPERSEDED',
                    "supersededById" = :superseded_by,
                    "statusUpdatedAt" = :updated_at
                WHERE id = :id AND "recordStatus" = 'ACTIVE'
                """
            ),
            {
                "id": prediction_id,
                "superseded_by": superseded_by,
                "updated_at": datetime.now(timezone.utc),
            },
        )


def is_duplicate_insert(error: IntegrityError) -> bool:
    message = str(error.orig).lower()
    return "prospectiveprediction_identity" in message or "unique" in message


def upsert_outcome(engine: Engine, row: dict[str, Any]) -> None:
    with engine.begin() as connection:
        connection.execute(
            text(
                """
                INSERT INTO "ProspectiveOutcome" (
                  id, "matchId", status, "homeGoals", "awayGoals", "scoreSemantics",
                  "resultFirstObservedAt", eligible, "exclusionReason", "updatedAt"
                )
                VALUES (
                  :id, :match_id, CAST(:status AS "MatchStatus"), :home_goals, :away_goals,
                  CAST(:semantics AS "ScoreSemantics"),
                  :observed_at, :eligible, :reason, :updated_at
                )
                ON CONFLICT ("matchId") DO UPDATE SET
                  status = EXCLUDED.status,
                  "homeGoals" = EXCLUDED."homeGoals",
                  "awayGoals" = EXCLUDED."awayGoals",
                  "scoreSemantics" = EXCLUDED."scoreSemantics",
                  "resultFirstObservedAt" = EXCLUDED."resultFirstObservedAt",
                  eligible = EXCLUDED.eligible,
                  "exclusionReason" = EXCLUDED."exclusionReason",
                  "updatedAt" = EXCLUDED."updatedAt"
                """
            ),
            row,
        )


def fetch_predictions(engine: Engine) -> list[dict[str, Any]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                """
                SELECT
                  p.id,
                  p."matchId" AS match_id,
                  p.origin,
                  p."policyName" AS policy_name,
                  p."leadTimeHours" AS lead_hours,
                  p."actualLeadHours" AS actual_lead_hours,
                  p."scheduledKickoffTime" AS scheduled_kickoff,
                  p."createdAt" AS created_at,
                  p.timing::text AS timing,
                  p."recordStatus"::text AS record_status,
                  p."freshnessStatus"::text AS freshness_status,
                  p."homeWinProbability" AS home_win,
                  p."drawProbability" AS draw,
                  p."awayWinProbability" AS away_win,
                  m.name AS model_name,
                  m.version AS model_version,
                  m."artifactFingerprint" AS artifact_fingerprint,
                  c.name AS competition_name,
                  s.name AS season_name,
                  ht.name AS home_team,
                  at.name AS away_team,
                  match.status::text AS match_status,
                  match."homeGoals" AS home_goals,
                  match."awayGoals" AS away_goals,
                  match."scoreSemantics"::text AS score_semantics,
                  match."kickoffTime" AS kickoff_time,
                  p."freshnessDetail" AS freshness_detail,
                  p.provenance AS provenance,
                  p."featureSnapshotFingerprint" AS feature_snapshot_fingerprint,
                  p."featureSchemaVersion" AS feature_schema_version
                FROM "ProspectivePrediction" p
                JOIN "DeployedModel" m ON m.id = p."deployedModelId"
                JOIN "Match" match ON match.id = p."matchId"
                JOIN "Team" ht ON ht.id = match."homeTeamId"
                JOIN "Team" at ON at.id = match."awayTeamId"
                JOIN "Season" s ON s.id = match."seasonId"
                JOIN "Competition" c ON c.id = s."competitionId"
                ORDER BY p."createdAt" ASC, p.id ASC
                """
            )
        ).mappings()
        return [dict(row) for row in rows]


def fetch_feature_snapshots(engine: Engine, *, policy_name: str = "lead-24h") -> list[dict[str, Any]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                """
                SELECT p."featureSnapshot" AS snapshot, m.name AS model_name, m.version AS model_version
                FROM "ProspectivePrediction" p
                JOIN "DeployedModel" m ON m.id = p."deployedModelId"
                WHERE p."policyName" = :policy
                  AND p.timing::text = 'ON_TIME'
                  AND p."recordStatus"::text = 'ACTIVE'
                  AND m.name = 'xgboost_c'
                """
            ),
            {"policy": policy_name},
        ).mappings()
        payloads = []
        for row in rows:
            snapshot = row["snapshot"]
            if isinstance(snapshot, str):
                snapshot = json.loads(snapshot)
            if isinstance(snapshot, dict):
                payloads.append(snapshot)
        return payloads


def fetch_operational_fixtures(
    engine: Engine,
    *,
    season_name: str,
    leagues: list[str],
    policy_name: str,
) -> tuple[list[dict[str, Any]], datetime | None]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                """
                SELECT
                  m.id::text AS match_id,
                  ht.name || ' vs ' || at.name AS match_name,
                  m."kickoffTime" AS kickoff,
                  m.status::text AS status,
                  m."kickoffPrecision"::text AS kickoff_precision,
                  MIN(o."firstObservedAt") AS first_observed_at,
                  MAX(o."fetchedAt") AS latest_fetch
                FROM "Match" m
                JOIN "Team" ht ON ht.id = m."homeTeamId"
                JOIN "Team" at ON at.id = m."awayTeamId"
                JOIN "Season" s ON s.id = m."seasonId"
                JOIN "Competition" c ON c.id = s."competitionId"
                LEFT JOIN "MatchObservation" o ON o."matchId" = m.id
                WHERE s.name = :season
                  AND c.name = ANY(:leagues)
                GROUP BY m.id, ht.name, at.name, m."kickoffTime", m.status, m."kickoffPrecision"
                """
            ),
            {"season": season_name, "leagues": leagues},
        ).mappings()
        fixtures = [dict(row) for row in rows]
        prediction_rows = connection.execute(
            text(
                """
                SELECT
                  p."matchId"::text AS match_id,
                  p."policyName" AS policy_name,
                  p.timing::text AS timing,
                  p."scheduledKickoffTime" AS scheduled_kickoff,
                  p."recordStatus"::text AS record_status
                FROM "ProspectivePrediction" p
                WHERE p."policyName" = :policy
                """
            ),
            {"policy": policy_name},
        ).mappings()
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in prediction_rows:
        grouped.setdefault(str(row["match_id"]), []).append(dict(row))
    latest = None
    for fixture in fixtures:
        fixture["predictions"] = grouped.get(str(fixture["match_id"]), [])
        fetched = fixture.get("latest_fetch")
        if isinstance(fetched, datetime) and (latest is None or fetched > latest):
            latest = fetched
    return fixtures, latest


def fetch_target_fixtures(engine: Engine, *, season_name: str, leagues: list[str], policy_name: str) -> list[dict[str, Any]]:
    """League fixtures with the predictions already stored for one policy."""
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                """
                SELECT
                  m.id::text AS match_id,
                  c.name AS competition,
                  ht.name AS home_team,
                  at.name AS away_team,
                  m."kickoffTime" AS kickoff,
                  m.status::text AS status,
                  m."kickoffPrecision"::text AS kickoff_precision
                FROM "Match" m
                JOIN "Team" ht ON ht.id = m."homeTeamId"
                JOIN "Team" at ON at.id = m."awayTeamId"
                JOIN "Season" s ON s.id = m."seasonId"
                JOIN "Competition" c ON c.id = s."competitionId"
                WHERE s.name = :season
                  AND c.name = ANY(:leagues)
                """
            ),
            {"season": season_name, "leagues": leagues},
        ).mappings()
        fixtures = [dict(row) for row in rows]
        prediction_rows = connection.execute(
            text(
                """
                SELECT
                  p."matchId"::text AS match_id,
                  p."policyName" AS policy_name,
                  p.timing::text AS timing,
                  p."scheduledKickoffTime" AS scheduled_kickoff,
                  p."recordStatus"::text AS record_status,
                  model.name AS model_name,
                  model.version AS model_version
                FROM "ProspectivePrediction" p
                JOIN "DeployedModel" model ON model.id = p."deployedModelId"
                WHERE p."policyName" = :policy
                """
            ),
            {"policy": policy_name},
        ).mappings()
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in prediction_rows:
        grouped.setdefault(str(row["match_id"]), []).append(dict(row))
    for fixture in fixtures:
        fixture["predictions"] = grouped.get(str(fixture["match_id"]), [])
        fixture["target_league"] = True
    return fixtures


def fetch_match_states(engine: Engine, match_ids: list[str]) -> list[dict[str, Any]]:
    if not match_ids:
        return []
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                """
                SELECT
                  m.id AS match_id,
                  m.status::text AS status,
                  m."homeGoals" AS home_goals,
                  m."awayGoals" AS away_goals,
                  m."scoreSemantics"::text AS score_semantics,
                  m."kickoffTime" AS kickoff_time,
                  m."kickoffPrecision"::text AS kickoff_precision,
                  ht.name AS home_team,
                  at.name AS away_team,
                  c.name AS competition_name,
                  s.name AS season_name
                FROM "Match" m
                JOIN "Team" ht ON ht.id = m."homeTeamId"
                JOIN "Team" at ON at.id = m."awayTeamId"
                JOIN "Season" s ON s.id = m."seasonId"
                JOIN "Competition" c ON c.id = s."competitionId"
                WHERE m.id::text = ANY(:ids)
                """
            ),
            {"ids": match_ids},
        ).mappings()
        return [dict(row) for row in rows]
