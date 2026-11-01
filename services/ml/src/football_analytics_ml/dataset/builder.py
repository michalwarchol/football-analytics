"""Build a labeled point-in-time frame from match records.

The database is not touched here. Callers pass already loaded records.
"""

from __future__ import annotations

import hashlib
from bisect import bisect_left
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import pandas as pd

from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.schemas import MatchRecord, TeamMatchStatistic, TeamSnapshotRecord
from football_analytics_ml.dataset.quality import median, missing_value_summary, reason_counts
from football_analytics_ml.dataset.splits import split_warning
from football_analytics_ml.features.builder import build_feature_columns
from football_analytics_ml.features.elo import EloEngine, EloMatch, EloTarget
from football_analytics_ml.features.history import TeamMatchView
from football_analytics_ml.features.point_in_time import (
    AVAILABILITY_ASSUMPTION,
    history_kickoff_limit,
    label_blocker,
    match_result_label,
    prediction_cutoff,
)
from football_analytics_ml.features.registry import (
    DATASET_VERSION,
    FEATURE_NAMES,
    FEATURE_SCHEMA_VERSION,
    FEATURE_SPECS,
    FLOAT_FEATURE_NAMES,
    IDENTIFIER_COLUMNS,
    INTEGER_FEATURE_NAMES,
    TARGET_COLUMNS,
)
from football_analytics_ml.features.snapshots import classify_snapshot, published_numeric
from football_analytics_ml.features.validation import TemporalCheck, temporal_validation_passed, validate_training_frame


@dataclass(frozen=True)
class Exclusion:
    match_id: str
    reason: str
    detail: str


@dataclass(frozen=True)
class TrainingDataset:
    frame: pd.DataFrame
    quality: dict[str, object]
    metadata: dict[str, object]
    checks: list[TemporalCheck]
    warnings: list[str]

    @property
    def passed(self) -> bool:
        return temporal_validation_passed(self.checks) and bool(self.quality.get("accounting_ok"))


def build_training_dataset(
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic] | None = None,
    snapshots: list[TeamSnapshotRecord] | None = None,
    config: DatasetConfig | None = None,
    *,
    source: dict[str, object] | None = None,
    generated_at: datetime | None = None,
) -> TrainingDataset:
    """Create one labeled row per eligible match.

    ``generated_at`` is injectable so tests can compare metadata. The CLI uses
    the current UTC time.
    """
    resolved = (config or DatasetConfig(competition_scope=frozenset())).validated()
    statistic_rows = list(statistics or [])
    snapshot_rows = list(snapshots or [])
    exclusions, history_matches, history_only, label_matches = _partition(matches, resolved)
    rows, priors, timelines = feature_rows_for_targets(
        history_matches,
        label_matches,
        statistic_rows,
        snapshot_rows,
        resolved,
        require_labels=True,
    )

    frame = _frame_from_rows(rows)
    checks = validate_training_frame(frame, cutoff_hours=resolved.cutoff_hours)
    accounting_ok = len(matches) == len(exclusions) + len(history_only) + len(label_matches)
    if not accounting_ok:
        checks.append(TemporalCheck("source_accounting", False, "source matches were not all classified"))
    warnings = _warnings(frame, statistic_rows, snapshot_rows, resolved)
    generated = generated_at or datetime.now(timezone.utc)
    if generated.tzinfo is None:
        generated = generated.replace(tzinfo=timezone.utc)
    quality = _quality(
        matches=matches,
        frame=frame,
        exclusions=exclusions,
        history_only=history_only,
        timelines=timelines,
        priors=priors,
        snapshots=snapshot_rows,
        checks=checks,
        warnings=warnings,
        team_names=_team_names(matches),
        accounting_ok=accounting_ok,
    )
    metadata = _metadata(
        frame=frame,
        config=resolved,
        statistics=statistic_rows,
        snapshots=snapshot_rows,
        matches=matches,
        source=source or {},
        warnings=warnings,
        generated_at=generated.astimezone(timezone.utc),
        quality=quality,
    )
    return TrainingDataset(frame, quality, metadata, checks, warnings)


def feature_rows_for_targets(
    history_matches: list[MatchRecord],
    targets: list[MatchRecord],
    statistics: list[TeamMatchStatistic],
    snapshots: list[TeamSnapshotRecord],
    config: DatasetConfig,
    *,
    require_labels: bool,
    cutoff_overrides: dict[str, datetime] | None = None,
) -> tuple[list[dict[str, object]], dict[str, list[int]], _Timelines]:
    """Build registry feature rows from the same helpers used by historical training.

    ``history_matches`` are completed matches that may update Elo and rolling
    form. A target is excluded from its own history by match id. Missing
    feature values stay null. This function does not fill them with zero and
    does not invent a result for an unfinished target.
    """
    stat_index = _index_statistics(statistics, config.statistics_provider)
    timelines = _Timelines(_build_views(history_matches, stat_index))
    engine = EloEngine(
        initial_rating=config.elo_initial_rating,
        k_factor=config.elo_k_factor,
        home_advantage=config.elo_home_advantage,
        offseason_regression=config.elo_offseason_regression,
    )
    ratings = engine.ratings_as_of(
        [_elo_match(match, config) for match in history_matches],
        [_elo_target(match, config, cutoff_overrides) for match in targets],
    )
    rows: list[dict[str, object]] = []
    priors: dict[str, list[int]] = defaultdict(list)
    for match in sorted(targets, key=lambda item: (item.kickoff_time, item.match_id)):
        cutoff = _cutoff_for(match, config, cutoff_overrides)
        limit = history_kickoff_limit(cutoff, config.result_availability_delay_hours)
        home_history = [view for view in timelines.before(match.home_team_id, limit) if view.match_id != match.match_id]
        away_history = [view for view in timelines.before(match.away_team_id, limit) if view.match_id != match.match_id]
        priors[match.home_team_id].append(len(home_history))
        priors[match.away_team_id].append(len(away_history))
        rating = ratings[match.match_id]
        features = build_feature_columns(
            home_history=home_history,
            away_history=away_history,
            kickoff_time=match.kickoff_time,
            home_elo=rating.home_elo,
            away_elo=rating.away_elo,
            form_weighting=config.form_weighting,
            home_published_ppg=published_numeric(snapshots, match.home_team_id, cutoff, config.published_ppg_key),
            away_published_ppg=published_numeric(snapshots, match.away_team_id, cutoff, config.published_ppg_key),
        )
        home_goals, away_goals, result = _label(match, require_labels=require_labels)
        rows.append(
            {
                "match_id": match.match_id,
                "competition_id": match.competition_id,
                "competition_name": match.competition_name,
                "season_id": match.season_id,
                "season_name": match.season_name,
                "home_team_id": match.home_team_id,
                "away_team_id": match.away_team_id,
                "kickoff_time": match.kickoff_time,
                "prediction_cutoff": cutoff,
                **features,
                "home_goals": home_goals,
                "away_goals": away_goals,
                "match_result": result,
            }
        )
    return rows, priors, timelines


def build_feature_frame_for_targets(
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic] | None,
    snapshots: list[TeamSnapshotRecord] | None,
    config: DatasetConfig,
    target_ids: set[str],
    *,
    cutoff_overrides: dict[str, datetime] | None = None,
) -> pd.DataFrame:
    """Feature rows for explicit targets, including matches that have no result."""
    resolved = config.validated()
    _exclusions, history_matches, _history_only, _labels = _partition(matches, resolved)
    by_id = {match.match_id: match for match in matches}
    targets: list[MatchRecord] = []
    for match_id in sorted(target_ids):
        match = by_id.get(match_id)
        if match is None or match.competition_id not in resolved.competition_scope:
            continue
        if match.kickoff_precision != "INSTANT" or match.home_team_id == match.away_team_id:
            continue
        targets.append(match)
    rows, _priors, _timelines = feature_rows_for_targets(
        history_matches,
        targets,
        list(statistics or []),
        list(snapshots or []),
        resolved,
        require_labels=False,
        cutoff_overrides=cutoff_overrides,
    )
    return _frame_from_rows(rows)


def _cutoff_for(
    match: MatchRecord,
    config: DatasetConfig,
    cutoff_overrides: dict[str, datetime] | None,
) -> datetime:
    if cutoff_overrides is not None and match.match_id in cutoff_overrides:
        cutoff = cutoff_overrides[match.match_id]
        if cutoff.tzinfo is None:
            raise ValueError(f"cutoff override for {match.match_id} must be timezone-aware")
        return cutoff.astimezone(timezone.utc)
    return prediction_cutoff(match.kickoff_time, config.cutoff_hours)


def _label(match: MatchRecord, *, require_labels: bool) -> tuple[int | None, int | None, str | None]:
    if match.home_goals is None or match.away_goals is None:
        if require_labels:
            raise RuntimeError(f"Labeled match {match.match_id} is missing a score")
        return None, None, None
    return match.home_goals, match.away_goals, match_result_label(match.home_goals, match.away_goals)


def _partition(
    matches: list[MatchRecord],
    config: DatasetConfig,
) -> tuple[list[Exclusion], list[MatchRecord], list[MatchRecord], list[MatchRecord]]:
    duplicate_ids = {match_id for match_id, count in Counter(match.match_id for match in matches).items() if count > 1}
    exclusions: list[Exclusion] = []
    history: list[MatchRecord] = []
    history_only: list[MatchRecord] = []
    labels: list[MatchRecord] = []
    for match in matches:
        if match.match_id in duplicate_ids:
            exclusions.append(Exclusion(match.match_id, "duplicate_match_id", "Duplicate match id in the source extract"))
            continue
        if match.competition_id not in config.competition_scope:
            exclusions.append(
                Exclusion(match.match_id, "outside_competition_scope", "Competition is outside the explicit scope")
            )
            continue
        blocker = label_blocker(match)
        if blocker is not None:
            exclusions.append(Exclusion(match.match_id, blocker, blocker))
            continue
        history.append(match)
        if config.export_season_names is not None and match.season_name not in config.export_season_names:
            history_only.append(match)
        else:
            labels.append(match)
    return exclusions, history, history_only, labels


def _index_statistics(
    statistics: list[TeamMatchStatistic],
    provider: str,
) -> dict[tuple[str, str], TeamMatchStatistic]:
    index: dict[tuple[str, str], TeamMatchStatistic] = {}
    for stat in statistics:
        if stat.data_source_identifier != provider:
            continue
        key = (stat.match_id, stat.team_id)
        if key in index:
            raise ValueError(f"Duplicate {provider} statistics for match {stat.match_id} and team {stat.team_id}")
        index[key] = stat
    return index


def _build_views(
    matches: list[MatchRecord],
    stat_index: dict[tuple[str, str], TeamMatchStatistic],
) -> dict[str, list[TeamMatchView]]:
    grouped: dict[str, list[TeamMatchView]] = defaultdict(list)
    for match in matches:
        if match.home_goals is None or match.away_goals is None:
            continue
        grouped[match.home_team_id].append(
            _view(match, team_id=match.home_team_id, is_home=True, scored=match.home_goals, conceded=match.away_goals, stat_index=stat_index)
        )
        grouped[match.away_team_id].append(
            _view(match, team_id=match.away_team_id, is_home=False, scored=match.away_goals, conceded=match.home_goals, stat_index=stat_index)
        )
    for views in grouped.values():
        views.sort(key=lambda view: (view.kickoff_time, view.match_id))
    return grouped


def _view(
    match: MatchRecord,
    *,
    team_id: str,
    is_home: bool,
    scored: int,
    conceded: int,
    stat_index: dict[tuple[str, str], TeamMatchStatistic],
) -> TeamMatchView:
    stat = stat_index.get((match.match_id, team_id))
    return TeamMatchView(
        match_id=match.match_id,
        competition_id=match.competition_id,
        season_id=match.season_id,
        kickoff_time=match.kickoff_time,
        is_home=is_home,
        goals_scored=scored,
        goals_conceded=conceded,
        shots=None if stat is None else stat.shots,
        shots_on_target=None if stat is None else stat.shots_on_target,
        corners=None if stat is None else stat.corners,
        xg=None if stat is None else stat.xg,
        xga=None if stat is None else stat.xga,
    )


def _elo_match(match: MatchRecord, config: DatasetConfig) -> EloMatch:
    if match.home_goals is None or match.away_goals is None:
        raise RuntimeError(f"Historical match {match.match_id} is missing a score")
    return EloMatch(
        match_id=match.match_id,
        season_id=match.season_id,
        result_available_at=match.kickoff_time + timedelta(hours=config.result_availability_delay_hours),
        home_team_id=match.home_team_id,
        away_team_id=match.away_team_id,
        home_goals=match.home_goals,
        away_goals=match.away_goals,
    )


def _elo_target(
    match: MatchRecord,
    config: DatasetConfig,
    cutoff_overrides: dict[str, datetime] | None = None,
) -> EloTarget:
    return EloTarget(
        match_id=match.match_id,
        season_id=match.season_id,
        cutoff=_cutoff_for(match, config, cutoff_overrides),
        home_team_id=match.home_team_id,
        away_team_id=match.away_team_id,
    )


class _Timelines:
    def __init__(self, views: dict[str, list[TeamMatchView]]) -> None:
        self.views = views
        self._kickoffs = {team_id: [view.kickoff_time for view in rows] for team_id, rows in views.items()}

    def before(self, team_id: str, limit: datetime) -> list[TeamMatchView]:
        rows = self.views.get(team_id, [])
        index = bisect_left(self._kickoffs.get(team_id, []), limit)
        return rows[:index]

    def team_ids(self) -> list[str]:
        return sorted(self.views)


def _frame_from_rows(rows: list[dict[str, object]]) -> pd.DataFrame:
    columns = [*IDENTIFIER_COLUMNS, *FEATURE_NAMES, *TARGET_COLUMNS]
    frame = pd.DataFrame(rows, columns=columns)
    frame["kickoff_time"] = pd.to_datetime(frame["kickoff_time"], utc=True)
    frame["prediction_cutoff"] = pd.to_datetime(frame["prediction_cutoff"], utc=True)
    for column in IDENTIFIER_COLUMNS:
        if column in {"kickoff_time", "prediction_cutoff"}:
            continue
        frame[column] = frame[column].astype("string")
    for column in FLOAT_FEATURE_NAMES:
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    for column in INTEGER_FEATURE_NAMES:
        frame[column] = pd.to_numeric(frame[column], errors="coerce").astype("Int64")
    frame["home_goals"] = pd.to_numeric(frame["home_goals"], errors="coerce").astype("Int64")
    frame["away_goals"] = pd.to_numeric(frame["away_goals"], errors="coerce").astype("Int64")
    frame["match_result"] = frame["match_result"].astype("string")
    return frame.sort_values(["kickoff_time", "match_id"], kind="mergesort").reset_index(drop=True)


def _warnings(
    frame: pd.DataFrame,
    statistics: list[TeamMatchStatistic],
    snapshots: list[TeamSnapshotRecord],
    config: DatasetConfig,
) -> list[str]:
    warnings: list[str] = []
    split_note = split_warning(frame)
    if split_note:
        warnings.append(split_note)
    provider_rows = [stat for stat in statistics if stat.data_source_identifier == config.statistics_provider]
    if not provider_rows:
        warnings.append(
            f"No MatchStatistics rows were loaded for provider {config.statistics_provider!r}. "
            "Shot, corner, and xG features are null."
        )
    elif not any(stat.xg is not None for stat in provider_rows):
        warnings.append(
            f"Provider {config.statistics_provider!r} has no xG values. "
            "xG features stay null and are not filled from another provider."
        )
    if not any(snapshot.availability == "PUBLISHED" and snapshot.published_at is not None for snapshot in snapshots):
        warnings.append(
            "No team snapshot has availability PUBLISHED with a publication timestamp. "
            "Published points-per-game features stay null."
        )
    return warnings


def _quality(
    *,
    matches: list[MatchRecord],
    frame: pd.DataFrame,
    exclusions: list[Exclusion],
    history_only: list[MatchRecord],
    timelines: _Timelines,
    priors: dict[str, list[int]],
    snapshots: list[TeamSnapshotRecord],
    checks: list[TemporalCheck],
    warnings: list[str],
    team_names: dict[str, str],
    accounting_ok: bool,
) -> dict[str, object]:
    coverage = missing_value_summary(frame)
    duplicate_ids = sorted(match_id for match_id, count in Counter(match.match_id for match in matches).items() if count > 1)
    excluded_ids: dict[str, list[str]] = defaultdict(list)
    for exclusion in exclusions:
        excluded_ids[exclusion.reason].append(exclusion.match_id)
    prior_values = [count for counts in priors.values() for count in counts]
    per_team: dict[str, dict[str, object]] = {}
    team_ids = set(timelines.team_ids()) | set(priors)
    for team_id in sorted(team_ids):
        team_priors = priors.get(team_id, [])
        per_team[team_id] = {
            "team_name": team_names.get(team_id, team_id),
            "completed_matches_in_scope": len(timelines.views.get(team_id, [])),
            "min_prior_matches_before_exported_fixture": min(team_priors) if team_priors else None,
            "max_prior_matches_before_exported_fixture": max(team_priors) if team_priors else None,
        }
    kickoff = pd.to_datetime(frame["kickoff_time"], utc=True) if len(frame) else pd.Series(dtype="datetime64[ns, UTC]")
    home_ppg = int(frame["home_published_overall_ppg"].notna().sum()) if len(frame) else 0
    away_ppg = int(frame["away_published_overall_ppg"].notna().sum()) if len(frame) else 0
    return {
        "total_source_matches": len(matches),
        "eligible_matches": len(frame),
        "excluded_matches": len(exclusions),
        "history_only_matches": len(history_only),
        "generated_records": len(frame),
        "accounting_ok": accounting_ok,
        "exclusion_reasons": reason_counts([exclusion.reason for exclusion in exclusions]),
        "excluded_match_ids": {reason: sorted(ids) for reason, ids in sorted(excluded_ids.items())},
        "history_only_match_ids": sorted(match.match_id for match in history_only),
        "date_range": {
            "start": None if kickoff.empty else kickoff.min().isoformat(),
            "end": None if kickoff.empty else kickoff.max().isoformat(),
        },
        "feature_count": len(FEATURE_NAMES),
        "missing_values_per_feature": {name: int(values["missing"]) for name, values in coverage.items()},
        "feature_coverage": {name: values["completeness"] for name, values in coverage.items()},
        "duplicate_match_ids": duplicate_ids,
        "source_status_counts": dict(sorted(Counter(match.status for match in matches).items())),
        "source_kickoff_precision_counts": dict(sorted(Counter(match.kickoff_precision for match in matches).items())),
        "historical_matches_per_team": per_team,
        "teams_without_prior_competition_history": _teams_without_prior_history(priors, team_names),
        "prior_match_distribution": {
            "min": min(prior_values) if prior_values else None,
            "median": median(prior_values),
            "max": max(prior_values) if prior_values else None,
        },
        "snapshot_audit": {
            "total": len(snapshots),
            "by_class": dict(sorted(Counter(classify_snapshot(snapshot) for snapshot in snapshots).items())),
            "exported_rows_with_home_ppg": home_ppg,
            "exported_rows_with_away_ppg": away_ppg,
        },
        "temporal_validation": {
            "passed": temporal_validation_passed(checks) and accounting_ok,
            "checks": [check.to_dict() for check in checks],
        },
        "warnings": warnings,
    }


def _metadata(
    *,
    frame: pd.DataFrame,
    config: DatasetConfig,
    statistics: list[TeamMatchStatistic],
    snapshots: list[TeamSnapshotRecord],
    matches: list[MatchRecord],
    source: dict[str, object],
    warnings: list[str],
    generated_at: datetime,
    quality: dict[str, object],
) -> dict[str, object]:
    provider_rows = [stat for stat in statistics if stat.data_source_identifier == config.statistics_provider]
    date_range = quality["date_range"]
    return {
        "dataset_version": DATASET_VERSION,
        "feature_schema_version": FEATURE_SCHEMA_VERSION,
        "generated_at": generated_at.isoformat(),
        "row_count": len(frame),
        "feature_count": len(FEATURE_NAMES),
        "sorting": ["kickoff_time", "match_id"],
        "source": {
            **source,
            "statistics_provider": config.statistics_provider,
            "xg_provider": config.statistics_provider,
            "xg_values_present": any(stat.xg is not None for stat in provider_rows),
            "match_statistics_rows": len(provider_rows),
            "team_snapshot_rows": len(snapshots),
        },
        "prediction_cutoff": {
            "hours_before_kickoff": config.cutoff_hours,
            "rule": "prediction_cutoff = kickoff_time - cutoff_hours",
        },
        "availability_assumptions": {
            "statement": AVAILABILITY_ASSUMPTION,
            "result_availability_delay_hours": config.result_availability_delay_hours,
            "kickoff_precision_required": "INSTANT",
            "match_statistics": "same delay as results; rows have no publication timestamp",
            "team_snapshots": "PUBLISHED and publishedAt < cutoff and asOf < cutoff",
            "competition_scope": sorted(config.competition_scope),
            "export_season_names": None if config.export_season_names is None else sorted(config.export_season_names),
        },
        "elo": {
            "initial_rating": config.elo_initial_rating,
            "k_factor": config.elo_k_factor,
            "home_advantage": config.elo_home_advantage,
            "offseason_regression": config.elo_offseason_regression,
            "home_advantage_applied_to": "expected score only; exported ratings stay venue-neutral",
            "parameter_selection": "Defaults are not fitted on this dataset. Select them from training rows only.",
        },
        "form": {"weighting": config.form_weighting, "scale": "weighted average points, from 0 to 3"},
        "rolling": {
            "windows": [3, 5, 10],
            "partial_statistic_policy": "complete window; a null statistic is not averaged and is not replaced with zero",
            "season_boundaries": "history is kept across seasons inside the competition scope",
        },
        "cross_season": {
            "elo": "Ratings carry across seasons when offseason_regression is 0. A team with no prior result in scope, including a newly promoted team, starts at the initial rating. No earlier performance is invented.",
            "rolling": "Windows include earlier matches from every competition in competition_scope, including previous seasons. Other competitions stay out.",
            "schedule": "days_since_previous_match keeps the real gap, including an offseason. It is not reset to zero at a season boundary.",
        },
        "competitions": _identity_rows(matches, "competition"),
        "seasons": _identity_rows(matches, "season"),
        "date_range": date_range,
        "feature_completeness": quality["feature_coverage"],
        "source_fingerprint": source_fingerprint(matches, statistics, snapshots, config.statistics_provider),
        "feature_schema": [spec.to_dict() for spec in FEATURE_SPECS],
        "identifier_columns": list(IDENTIFIER_COLUMNS),
        "target_columns": list(TARGET_COLUMNS),
        "warnings": warnings,
    }


def source_fingerprint(
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic],
    snapshots: list[TeamSnapshotRecord],
    provider: str,
) -> str:
    """Stable hash of the inputs that can change a feature row."""
    lines: list[str] = []
    for match in sorted(matches, key=lambda item: item.match_id):
        lines.append(
            "|".join(
                [
                    match.match_id,
                    match.competition_id,
                    match.season_id,
                    match.home_team_id,
                    match.away_team_id,
                    match.kickoff_time.astimezone(timezone.utc).isoformat(),
                    match.kickoff_precision,
                    match.status,
                    _token(match.home_goals),
                    _token(match.away_goals),
                ]
            )
        )
    for stat in sorted(statistics, key=lambda item: (item.data_source_identifier, item.match_id, item.team_id)):
        if stat.data_source_identifier != provider:
            continue
        lines.append(
            "|".join(
                [
                    "stat",
                    stat.match_id,
                    stat.team_id,
                    stat.data_source_identifier,
                    _token(stat.shots),
                    _token(stat.shots_on_target),
                    _token(stat.corners),
                    _token(stat.xg),
                    _token(stat.xga),
                ]
            )
        )
    for snapshot in sorted(snapshots, key=lambda item: item.snapshot_id):
        published = "" if snapshot.published_at is None else snapshot.published_at.astimezone(timezone.utc).isoformat()
        lines.append(
            "|".join(
                [
                    "snapshot",
                    snapshot.snapshot_id,
                    snapshot.team_id,
                    snapshot.availability,
                    snapshot.as_of.astimezone(timezone.utc).isoformat(),
                    published,
                    _token(snapshot.statistics.get("preMatchOverallPpg")),
                ]
            )
        )
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()


def _token(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, float):
        return format(value, ".6f")
    return str(value)


def _team_names(matches: list[MatchRecord]) -> dict[str, str]:
    names: dict[str, str] = {}
    for match in matches:
        names[match.home_team_id] = match.home_team_name
        names[match.away_team_id] = match.away_team_name
    return names


def _teams_without_prior_history(
    priors: dict[str, list[int]],
    team_names: dict[str, str],
) -> list[dict[str, object]]:
    """Teams whose first exported match has no earlier result inside the competition scope.

    A newly promoted team is this case. The initial Elo rating is used and rolling
    rates stay null. Nothing is filled in from another competition or a guessed table.
    """
    rows: list[dict[str, object]] = []
    for team_id, counts in sorted(priors.items()):
        openings = sum(1 for count in counts if count == 0)
        if openings == 0:
            continue
        rows.append(
            {
                "team_id": team_id,
                "team_name": team_names.get(team_id, team_id),
                "exported_matches_with_no_prior_history": openings,
            }
        )
    return rows


def _identity_rows(matches: list[MatchRecord], kind: str) -> list[dict[str, str]]:
    seen: dict[str, dict[str, str]] = {}
    for match in matches:
        if kind == "competition":
            seen[match.competition_id] = {
                "competition_id": match.competition_id,
                "competition_name": match.competition_name,
            }
        else:
            seen[match.season_id] = {
                "season_id": match.season_id,
                "season_name": match.season_name,
                "competition_id": match.competition_id,
            }
    return [seen[key] for key in sorted(seen)]
