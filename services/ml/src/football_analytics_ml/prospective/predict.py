"""Build prospective probabilities without backdating the creation time."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
from sqlalchemy.exc import IntegrityError

from football_analytics_ml.data.schemas import MatchRecord, TeamMatchStatistic, TeamSnapshotRecord
from football_analytics_ml.dataset.variants import CrossCompetitionConfig, build_inference_variants
from football_analytics_ml.features.registry import FEATURE_SCHEMA_VERSION
from football_analytics_ml.prospective import JUSTIFIED_FEATURE_DIFFERENCES, PARITY_VERSION
from football_analytics_ml.prospective.freshness import assess_freshness
from football_analytics_ml.prospective.ledger import ExistingPrediction, normalize_probabilities, plan_storage
from football_analytics_ml.prospective.observations import filter_sources_for_cutoff, result_observation_index
from football_analytics_ml.prospective.schema import (
    FeatureSchemaError,
    fingerprint_payload,
    require_feature_columns,
    snapshot_payload,
    variant_c_columns,
)
from football_analytics_ml.prospective.scoring import score_elo, score_xgboost
from football_analytics_ml.prospective.skip_reasons import skip_category
from football_analytics_ml.prospective.store import (
    create_write_engine,
    ensure_model,
    existing_predictions,
    insert_prediction,
    is_duplicate_insert,
    supersede,
)
from football_analytics_ml.prospective.timing import TimingDecision, authentic_created_at, classify_horizon_time, classify_prediction_time


def run_batch(
    *,
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic],
    snapshots: list[TeamSnapshotRecord],
    observation_rows: list[dict[str, object]],
    config: dict[str, Any],
    deployment: dict[str, Any],
    created_at: datetime,
    allow_early: bool,
    allow_late: bool,
    lead_hours: list[float],
    execute: bool,
    database_url: str | None,
    model_dirs: dict[str, Path],
    horizon: dict[str, Any] | None = None,
    shadow: dict[str, Any] | None = None,
) -> dict[str, Any]:
    created_at = authentic_created_at(created_at, datetime.now(timezone.utc)) if execute else created_at
    if horizon is not None and isinstance(horizon.get("target_competitions"), list):
        league_names = {str(name) for name in horizon["target_competitions"]}
    else:
        league_names = {item["name"] for item in _league_entries(config)}
    league_ids = {
        match.competition_id
        for match in matches
        if match.competition_name in league_names and match.season_name == config["season"]
    }
    targets = [
        match
        for match in matches
        if match.competition_id in league_ids
        and match.season_name == config["season"]
        and match.status in {"SCHEDULED", "POSTPONED"}
        and match.kickoff_precision == "INSTANT"
        and match.kickoff_time > created_at
    ]
    observed = result_observation_index(observation_rows)
    current_finished_ids = {
        match.match_id
        for match in matches
        if match.season_name == config["season"] and match.status == "FINISHED"
    }
    summary: dict[str, Any] = {
        "execute": execute,
        "created_at": created_at.isoformat(),
        "targets": len(targets),
        "stored": 0,
        "skipped": [],
        "failures": [],
        "duplicates": 0,
        "superseded": 0,
        "dry_run_rows": [],
        "policy_name": None if horizon is None else str(horizon["policy_name"]),
        "probabilities_overwritten": False,
        "shadow_enabled": shadow is not None,
    }
    if not league_ids:
        _skip(summary, reason="no_current_season_leagues", detail="No league rows exist for the configured season.")
        return summary
    jobs = _model_jobs(deployment, model_dirs, shadow)
    model_ids: dict[str, str] = {}
    engine = None
    if execute:
        if not database_url:
            raise RuntimeError("DATABASE_URL is required to store predictions")
        engine = create_write_engine(database_url)
        frozen_at = datetime.fromisoformat(str(deployment["frozen_at"]))
        for role, name, _directory, spec in jobs:
            model_ids[f"{role}:{name}"] = ensure_model(engine, spec, frozen_at=frozen_at)
    cross = CrossCompetitionConfig(
        target_competition_ids=frozenset(league_ids),
        cutoff_hours=float(config["default_lead_hours"]),
        result_availability_delay_hours=float(config["result_availability_delay_hours"]),
        statistics_provider=str(config["statistics_provider"]),
    )
    required = variant_c_columns()
    blocked_statuses = set(horizon.get("block_when_freshness") or config["block_when_freshness"]) if horizon else set(config["block_when_freshness"])
    for target in targets:
        if horizon is not None and target.status != "SCHEDULED":
            _skip(
                summary,
                match_id=target.match_id,
                reason=f"status_{str(target.status).lower()}",
                policy_name=horizon["policy_name"],
            )
            continue
        decisions = (
            [
                classify_horizon_time(
                    kickoff=target.kickoff_time,
                    created_at=created_at,
                    min_lead_hours=float(horizon["min_lead_hours"]),
                    max_lead_hours=float(horizon["max_lead_hours"]),
                    policy_name=str(horizon["policy_name"]),
                )
            ]
            if horizon is not None
            else [
                classify_prediction_time(
                    kickoff=target.kickoff_time,
                    created_at=created_at,
                    lead_hours=lead,
                    early_window_hours=float(config["early_window_hours"]),
                    allow_early=allow_early,
                    allow_late=allow_late,
                )
                for lead in lead_hours
            ]
        )
        for decision in decisions:
            lead = decision.lead_hours
            if decision.action != "store" or decision.cutoff is None or decision.policy_name is None:
                _skip(
                    summary,
                    match_id=target.match_id,
                    lead_hours=lead,
                    reason=decision.reason,
                    policy_name=None if horizon is None else horizon["policy_name"],
                )
                continue
            try:
                frame, provenance, freshness = _features_for_target(
                    matches=matches,
                    statistics=statistics,
                    snapshots=snapshots,
                    observation_rows=observation_rows,
                    observed=observed,
                    target=target,
                    cutoff=decision.cutoff,
                    created_at=created_at,
                    config=config,
                    cross=cross,
                    required=required,
                    current_finished_ids=current_finished_ids,
                )
            except (FeatureSchemaError, RuntimeError, ValueError) as error:
                summary["failures"].append(
                    {
                        "match_id": target.match_id,
                        "lead_hours": lead,
                        "error": str(error),
                        "category": "missing_required_features",
                    }
                )
                continue
            if freshness.blocked or freshness.status in blocked_statuses:
                _skip(
                    summary,
                    match_id=target.match_id,
                    lead_hours=lead,
                    reason=freshness.status,
                    warnings=freshness.warnings,
                )
                continue
            for role, model_name, directory, spec in jobs:
                try:
                    probabilities = _score(model_name, directory, frame)
                    home, draw, away = normalize_probabilities(*probabilities)
                except (FeatureSchemaError, RuntimeError, ValueError) as error:
                    summary["failures"].append(
                        {
                            "match_id": target.match_id,
                            "model": model_name,
                            "model_version": spec.get("version"),
                            "prediction_role": role,
                            "lead_hours": lead,
                            "error": str(error),
                            "category": skip_category(str(error)),
                        }
                    )
                    continue
                record = _record(
                    target=target,
                    decision=decision,
                    created_at=created_at,
                    freshness_status=freshness.status,
                    warnings=freshness.warnings,
                    provenance=provenance,
                    frame=frame,
                    model_name=model_name,
                    model_spec=spec,
                    prediction_role=role,
                    home=home,
                    draw=draw,
                    away=away,
                )
                if not execute or engine is None:
                    summary["dry_run_rows"].append(record)
                    continue
                _store_record(engine, summary, record, model_ids[f"{role}:{model_name}"], target.match_id)
    return summary


def _features_for_target(
    *,
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic],
    snapshots: list[TeamSnapshotRecord],
    observation_rows: list[dict[str, object]],
    observed: dict[str, datetime],
    target: MatchRecord,
    cutoff: datetime,
    created_at: datetime,
    config: dict[str, Any],
    cross: CrossCompetitionConfig,
    required: list[str],
    current_finished_ids: set[str],
) -> tuple[pd.DataFrame, dict[str, Any], Any]:
    filtered, unverified, excluded = filter_sources_for_cutoff(
        matches, observed, target_id=target.match_id, cutoff=cutoff
    )
    variants = build_inference_variants(
        filtered,
        statistics,
        snapshots,
        cross,
        target_ids={target.match_id},
        cutoff_overrides={target.match_id: cutoff},
    )
    frame = variants.full_context
    if frame.empty:
        raise FeatureSchemaError("feature generation produced no row")
    require_feature_columns(frame, required)
    row = frame.iloc[0]
    home_sample = row.get("home_sample_count_last_5")
    away_sample = row.get("away_sample_count_last_5")
    missing_history = _empty_sample(home_sample) and _empty_sample(away_sample)
    target_fetches = [
        item["fetched_at"]
        for item in observation_rows
        if str(item.get("match_id")) == target.match_id and isinstance(item.get("fetched_at"), datetime)
    ]
    known_target_fetches = [item for item in target_fetches if item <= created_at]
    latest_fetch = max(known_target_fetches) if known_target_fetches else (max(target_fetches) if target_fetches else None)
    unknown_publication = any(
        str(item.get("match_id")) in set(unverified) or (
            str(item.get("match_id")) != target.match_id
            and str(item.get("status")) == "FINISHED"
            and item.get("published_at") is None
            and str(item.get("match_id")) not in set(excluded)
        )
        for item in observation_rows
    )
    recent_fetches = [
        item["fetched_at"]
        for item in observation_rows
        if str(item.get("match_id")) in current_finished_ids and isinstance(item.get("fetched_at"), datetime)
    ]
    known_fetches = [item for item in recent_fetches if item <= created_at]
    recent_fetch = max(known_fetches) if known_fetches else (max(recent_fetches) if recent_fetches else None)
    null_features = sum(1 for column in required if _empty_feature(row.get(column)))
    freshness = assess_freshness(
        kickoff_precision=target.kickoff_precision,
        unverified_history=bool(unverified),
        unknown_publication=unknown_publication,
        missing_history=missing_history,
        schema_error=None,
        latest_target_fetch=latest_fetch if isinstance(latest_fetch, datetime) else None,
        created_at=created_at,
        stale_fetch_hours=float(config["stale_fetch_hours"]),
        block_on_unverified_history=bool(config["block_on_unverified_history"]),
        latest_recent_result_fetch=recent_fetch if isinstance(recent_fetch, datetime) else None,
        null_feature_count=null_features,
        block_on_post_cutoff_observation=bool(config.get("block_on_post_cutoff_observation", False)),
    )
    history_ids = sorted(
        match.match_id for match in filtered if match.match_id != target.match_id and match.status == "FINISHED"
    )
    provenance = {
        "history_count": len(history_ids),
        "history_fingerprint": fingerprint_payload({identifier: True for identifier in history_ids}),
        "excluded_result_ids": excluded,
        "unverified_history_count": len(unverified),
        "statistics_provider": config["statistics_provider"],
        "feature_cutoff": cutoff.isoformat(),
        "parity_version": PARITY_VERSION,
        "justified_feature_differences": list(JUSTIFIED_FEATURE_DIFFERENCES),
        "feature_schema_version": FEATURE_SCHEMA_VERSION,
        "historical_provenance": freshness.historical_provenance,
        "current_fixture_freshness": freshness.current_fixture_freshness,
        "recent_result_freshness": freshness.recent_result_freshness,
        "feature_coverage": freshness.feature_coverage,
        "prediction_readiness": freshness.prediction_readiness,
    }
    return frame, provenance, freshness


def _score(model_name: str, path: Path, frame: pd.DataFrame) -> tuple[float, float, float]:
    if model_name == "xgboost_c":
        return score_xgboost(path, frame)
    if model_name == "elo":
        return score_elo(path / "model.json", frame)
    raise RuntimeError(f"unknown model {model_name}")


def _record(
    *,
    target: MatchRecord,
    decision: TimingDecision,
    created_at: datetime,
    freshness_status: str,
    warnings: list[str],
    provenance: dict[str, Any],
    frame: pd.DataFrame,
    model_name: str,
    model_spec: dict[str, Any],
    prediction_role: str,
    home: str,
    draw: str,
    away: str,
) -> dict[str, Any]:
    model = model_spec
    snapshot = snapshot_payload(frame.iloc[0], variant_c_columns())
    if decision.timing == "LATE":
        warnings = [*warnings, "This row is a late prediction and is not a 24-hour pre-match forecast."]
    if decision.reason == "early":
        warnings = [*warnings, "This row was created before the configured lead-time window and is not that lead-time forecast."]
    return {
        "match_id": target.match_id,
        "model_name": model_name,
        "policy_name": decision.policy_name,
        "lead_hours": f"{float(decision.lead_hours):.2f}",
        "actual_lead": f"{float(decision.actual_lead_hours):.3f}",
        "kickoff": target.kickoff_time,
        "created_at": created_at,
        "cutoff": decision.cutoff,
        "schema_version": f"{FEATURE_SCHEMA_VERSION}+{model['feature_schema_version']}",
        "fingerprint": fingerprint_payload(snapshot),
        "snapshot": json.dumps(snapshot),
        "provenance": json.dumps({**provenance, "prediction_role": prediction_role, "model_version": model["version"]}),
        "freshness": freshness_status,
        "freshness_detail": json.dumps(
            {
                "warnings": warnings,
                "policy_reason": decision.reason,
                "historical_provenance": provenance.get("historical_provenance"),
                "current_fixture_freshness": provenance.get("current_fixture_freshness"),
                "recent_result_freshness": provenance.get("recent_result_freshness"),
                "feature_coverage": provenance.get("feature_coverage"),
                "prediction_readiness": provenance.get("prediction_readiness"),
                "prediction_role": prediction_role,
            }
        ),
        "timing": decision.timing,
        "home": home,
        "draw": draw,
        "away": away,
        "warnings": json.dumps(warnings),
        "artifact_fingerprint": model["artifact_fingerprint"],
        "model_version": model["version"],
    }


def _store_record(engine: Any, summary: dict[str, Any], record: dict[str, Any], model_id: str, match_id: str) -> None:
    existing = [
        ExistingPrediction(
            prediction_id=str(row["id"]),
            policy_name=str(row["policy_name"]),
            scheduled_kickoff=row["scheduled_kickoff"],
            record_status=str(row["record_status"]),
        )
        for row in existing_predictions(engine, match_id, model_id)
    ]
    kickoff = record["kickoff"]
    if isinstance(kickoff, datetime) and kickoff.tzinfo is None:
        raise RuntimeError("scheduled kickoff lost its timezone")
    plan = plan_storage(existing, policy_name=str(record["policy_name"]), scheduled_kickoff=kickoff)
    if plan.action == "duplicate":
        summary["duplicates"] += 1
        return
    try:
        prediction_id = insert_prediction(engine, {**record, "model_id": model_id})
    except IntegrityError as error:
        if is_duplicate_insert(error):
            summary["duplicates"] += 1
            return
        raise
    for old_id in plan.supersede_ids:
        supersede(engine, old_id, prediction_id)
        summary["superseded"] += 1
    summary["stored"] += 1


def _model_jobs(
    deployment: dict[str, Any],
    model_dirs: dict[str, Path],
    shadow: dict[str, Any] | None,
) -> list[tuple[str, str, Path, dict[str, Any]]]:
    jobs = [
        ("PRIMARY", name, model_dirs[name], deployment["models"][name])
        for name in ("xgboost_c", "elo")
    ]
    if shadow is None:
        return jobs
    shadow_dirs = shadow["dirs"]
    for name in ("xgboost_c", "elo"):
        jobs.append(("SHADOW", name, shadow_dirs[name], shadow["models"][name]))
    return jobs


def _skip(summary: dict[str, Any], **fields: Any) -> None:
    fields["category"] = skip_category(str(fields.get("reason") or "other"))
    summary["skipped"].append(fields)


def _league_entries(config: dict[str, Any]) -> list[dict[str, str]]:
    raw = config.get("leagues")
    if isinstance(raw, list):
        return raw
    return [
        {"name": "Premier League"},
        {"name": "La Liga"},
        {"name": "Serie A"},
        {"name": "Bundesliga"},
        {"name": "Ligue 1"},
    ]


def _empty_feature(value: object) -> bool:
    if value is None:
        return True
    try:
        return bool(pd.isna(value))
    except TypeError:
        return False


def _empty_sample(value: object) -> bool:
    if value is None or (isinstance(value, float) and pd.isna(value)):
        return True
    try:
        if pd.isna(value):
            return True
    except TypeError:
        pass
    return int(value) == 0  # type: ignore[arg-type]
