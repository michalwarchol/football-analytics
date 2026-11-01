"""Three aligned dataset variants over the same domestic-league targets.

Variant A uses the existing league-only feature builder and does not see cup
matches. Variant B adds schedule context. Variant C adds regulation-time
performance context and an experimental cross-competition Elo.
"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import pandas as pd

from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.schemas import MatchRecord, TeamMatchStatistic, TeamSnapshotRecord
from football_analytics_ml.dataset.builder import build_feature_frame_for_targets, build_training_dataset
from football_analytics_ml.features.cross_competition import (
    REGULATION_SEMANTICS,
    ContextFixture,
    performance_features,
    schedule_features,
)
from football_analytics_ml.features.cross_registry import (
    CROSS_COMPETITION_FEATURE_SET,
    CROSS_ELO_FEATURE_NAMES,
    PERFORMANCE_FEATURE_NAMES,
    SCHEDULE_FEATURE_NAMES,
)
from football_analytics_ml.features.elo import EloEngine, EloMatch, EloTarget
from football_analytics_ml.features.point_in_time import prediction_cutoff
from football_analytics_ml.features.registry import DATASET_VERSION, FEATURE_SCHEMA_VERSION

DEFAULT_CONTEXT_CATEGORIES = frozenset(
    {"DOMESTIC_LEAGUE", "DOMESTIC_CUP", "DOMESTIC_LEAGUE_CUP", "EUROPEAN_CUP"}
)


@dataclass(frozen=True)
class CrossCompetitionConfig:
    target_competition_ids: frozenset[str]
    context_categories: frozenset[str] = DEFAULT_CONTEXT_CATEGORIES
    cutoff_hours: float = 24.0
    result_availability_delay_hours: float = 3.0
    statistics_provider: str = "footystats"
    include_cross_elo: bool = True
    elo_initial_rating: float = 1500.0
    elo_k_factor: float = 20.0
    elo_home_advantage: float = 100.0


@dataclass(frozen=True)
class DatasetVariants:
    league_only: pd.DataFrame
    league_schedule: pd.DataFrame
    full_context: pd.DataFrame
    metadata: dict[str, object]

    @property
    def aligned(self) -> bool:
        return _same_targets(self.league_only, self.league_schedule) and _same_targets(
            self.league_only, self.full_context
        )


def build_dataset_variants(
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic] | None = None,
    snapshots: list[TeamSnapshotRecord] | None = None,
    config: CrossCompetitionConfig | None = None,
    *,
    generated_at: datetime | None = None,
) -> DatasetVariants:
    resolved = config or CrossCompetitionConfig(target_competition_ids=frozenset())
    if not resolved.target_competition_ids:
        raise ValueError("target_competition_ids is required")
    statistic_rows = list(statistics or [])
    target_matches = [match for match in matches if match.competition_id in resolved.target_competition_ids]
    league = build_training_dataset(
        target_matches,
        statistic_rows,
        snapshots,
        DatasetConfig(
            cutoff_hours=resolved.cutoff_hours,
            result_availability_delay_hours=resolved.result_availability_delay_hours,
            statistics_provider=resolved.statistics_provider,
            elo_initial_rating=resolved.elo_initial_rating,
            elo_k_factor=resolved.elo_k_factor,
            elo_home_advantage=resolved.elo_home_advantage,
            competition_scope=resolved.target_competition_ids,
        ),
        generated_at=generated_at or datetime(2026, 1, 1, tzinfo=timezone.utc),
    )
    context = context_feature_frame(league.frame, matches, statistic_rows, resolved)
    league_only, league_schedule, full_context = assemble_variant_frames(league.frame, context, resolved)
    variants = DatasetVariants(
        league_only=league_only,
        league_schedule=league_schedule,
        full_context=full_context,
        metadata=_metadata(matches, resolved, league.metadata, full_context, generated_at),
    )
    if not variants.aligned:
        raise RuntimeError("dataset variants do not share targets and cutoffs")
    return variants


def context_feature_frame(
    league_frame: pd.DataFrame,
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic],
    config: CrossCompetitionConfig,
) -> pd.DataFrame:
    """Cross-competition columns aligned to ``league_frame`` row order."""
    if league_frame.empty:
        columns = ["match_id", *SCHEDULE_FEATURE_NAMES, *PERFORMANCE_FEATURE_NAMES]
        if config.include_cross_elo:
            columns.extend(CROSS_ELO_FEATURE_NAMES)
        return pd.DataFrame(columns=columns)
    overrides = {str(row["match_id"]): _as_utc(row["prediction_cutoff"]) for _, row in league_frame.iterrows()}
    stat_index = _stat_index(statistics, config.statistics_provider)
    by_team, elo_ratings = _fixtures_by_team(matches, config, stat_index, overrides)
    rows = [_context_row(match, by_team, elo_ratings, config) for _, match in league_frame.iterrows()]
    context = pd.DataFrame(rows)
    if list(context["match_id"]) != list(league_frame["match_id"].astype(str)):
        raise RuntimeError("cross-competition rows are not aligned with league targets")
    return context


def assemble_variant_frames(
    league_frame: pd.DataFrame,
    context: pd.DataFrame,
    config: CrossCompetitionConfig,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """League-only, league-plus-schedule, and full-context frames. No values are filled with zero."""
    working = context
    elo_columns = list(CROSS_ELO_FEATURE_NAMES) if config.include_cross_elo else []
    if not config.include_cross_elo:
        drop = [name for name in CROSS_ELO_FEATURE_NAMES if name in working.columns]
        if drop:
            working = working.drop(columns=drop)
    league_only = league_frame.copy()
    schedule = working[list(SCHEDULE_FEATURE_NAMES)]
    league_schedule = pd.concat([league_only.reset_index(drop=True), schedule.reset_index(drop=True)], axis=1)
    full_columns = list(PERFORMANCE_FEATURE_NAMES) + elo_columns
    full_context = pd.concat(
        [league_schedule.reset_index(drop=True), working[full_columns].reset_index(drop=True)],
        axis=1,
    )
    return league_only, league_schedule, full_context


def build_inference_variants(
    matches: list[MatchRecord],
    statistics: list[TeamMatchStatistic] | None = None,
    snapshots: list[TeamSnapshotRecord] | None = None,
    config: CrossCompetitionConfig | None = None,
    *,
    target_ids: set[str],
    cutoff_overrides: dict[str, datetime] | None = None,
    generated_at: datetime | None = None,
) -> DatasetVariants:
    """Dataset A/B/C rows for explicit fixtures. Targets do not need a result."""
    resolved = config or CrossCompetitionConfig(target_competition_ids=frozenset())
    if not resolved.target_competition_ids:
        raise ValueError("target_competition_ids is required")
    statistic_rows = list(statistics or [])
    league_frame = build_feature_frame_for_targets(
        matches,
        statistic_rows,
        snapshots,
        DatasetConfig(
            cutoff_hours=resolved.cutoff_hours,
            result_availability_delay_hours=resolved.result_availability_delay_hours,
            statistics_provider=resolved.statistics_provider,
            elo_initial_rating=resolved.elo_initial_rating,
            elo_k_factor=resolved.elo_k_factor,
            elo_home_advantage=resolved.elo_home_advantage,
            competition_scope=resolved.target_competition_ids,
        ),
        target_ids,
        cutoff_overrides=cutoff_overrides,
    )
    context = context_feature_frame(league_frame, matches, statistic_rows, resolved)
    league_only, league_schedule, full_context = assemble_variant_frames(league_frame, context, resolved)
    return DatasetVariants(
        league_only=league_only,
        league_schedule=league_schedule,
        full_context=full_context,
        metadata={
            "inference": True,
            "feature_set": CROSS_COMPETITION_FEATURE_SET,
            "league_feature_schema_version": FEATURE_SCHEMA_VERSION,
            "target_ids": sorted(target_ids),
            "rows": int(len(full_context)),
            "generated_at": (generated_at or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat(),
            "labels_required": False,
            "missing_values_filled_with_zero": False,
        },
    )


def _context_row(
    match: pd.Series,
    by_team: dict[str, list[ContextFixture]],
    elo_ratings: dict[str, dict[str, float]],
    config: CrossCompetitionConfig,
) -> dict[str, object]:
    kickoff = pd.Timestamp(match["kickoff_time"]).to_pydatetime()
    if kickoff.tzinfo is None:
        kickoff = kickoff.replace(tzinfo=timezone.utc)
    if "prediction_cutoff" in match.index and pd.notna(match["prediction_cutoff"]):
        cutoff = _as_utc(match["prediction_cutoff"])
    else:
        cutoff = prediction_cutoff(kickoff, config.cutoff_hours)
    limit = cutoff
    home = _before(by_team.get(str(match["home_team_id"]), []), limit, str(match["match_id"]))
    away = _before(by_team.get(str(match["away_team_id"]), []), limit, str(match["match_id"]))
    home_schedule = schedule_features(home, kickoff)
    away_schedule = schedule_features(away, kickoff)
    home_performance = performance_features(home)
    away_performance = performance_features(away)
    row: dict[str, object] = {"match_id": str(match["match_id"])}
    row.update(_prefix("home", home_schedule))
    row.update(_prefix("away", away_schedule))
    row["rest_days_difference_all_comp"] = _subtract(home_schedule["rest_days_all_comp"], away_schedule["rest_days_all_comp"])
    row["matches_last_7_difference_all_comp"] = _subtract(
        home_schedule["matches_last_7_all_comp"], away_schedule["matches_last_7_all_comp"]
    )
    row["matches_last_14_difference_all_comp"] = _subtract(
        home_schedule["matches_last_14_all_comp"], away_schedule["matches_last_14_all_comp"]
    )
    row["short_rest_difference_all_comp"] = _subtract(
        home_schedule["short_rest_matches_last_10"], away_schedule["short_rest_matches_last_10"]
    )
    row.update(_prefix("home", home_performance))
    row.update(_prefix("away", away_performance))
    if config.include_cross_elo:
        rating = elo_ratings[str(match["match_id"])]
        row["home_elo_all_comp"] = rating["home_elo_all_comp"]
        row["away_elo_all_comp"] = rating["away_elo_all_comp"]
        row["elo_difference_all_comp"] = rating["elo_difference_all_comp"]
        row["home_elo_all_comp_is_prior"] = rating["home_elo_all_comp_is_prior"]
        row["away_elo_all_comp_is_prior"] = rating["away_elo_all_comp_is_prior"]
    return row


def _as_utc(value: object) -> datetime:
    stamp = pd.Timestamp(value)
    if stamp.tzinfo is None:
        stamp = stamp.tz_localize("UTC")
    else:
        stamp = stamp.tz_convert("UTC")
    return stamp.to_pydatetime()


def _fixtures_by_team(
    matches: list[MatchRecord],
    config: CrossCompetitionConfig,
    stat_index: dict[tuple[str, str], TeamMatchStatistic],
    cutoff_overrides: dict[str, datetime] | None = None,
) -> tuple[dict[str, list[ContextFixture]], dict[str, dict[str, float]]]:
    grouped: dict[str, list[ContextFixture]] = defaultdict(list)
    delay = timedelta(hours=config.result_availability_delay_hours)
    for match in matches:
        if not _context_match(match, config):
            continue
        if match.kickoff_precision != "INSTANT" or match.status != "FINISHED":
            continue
        available_at = match.kickoff_time + delay
        for team_id, is_home in ((match.home_team_id, True), (match.away_team_id, False)):
            stat = stat_index.get((match.match_id, team_id))
            scored = match.home_goals if is_home else match.away_goals
            conceded = match.away_goals if is_home else match.home_goals
            grouped[team_id].append(
                ContextFixture(
                    match_id=match.match_id,
                    kickoff_time=match.kickoff_time,
                    available_at=available_at,
                    competition_category=_category(match, config),
                    is_home=is_home,
                    neutral=bool(match.neutral_venue or match.no_home_away),
                    score_semantics=match.score_semantics,
                    goals_scored=scored,
                    goals_conceded=conceded,
                    xg=None if stat is None else stat.xg,
                    xga=None if stat is None else stat.xga,
                )
            )
    for fixtures in grouped.values():
        fixtures.sort(key=lambda item: (item.kickoff_time, item.match_id))
    return grouped, _cross_elo_ratings(matches, config, cutoff_overrides)


def _cross_elo_ratings(
    matches: list[MatchRecord],
    config: CrossCompetitionConfig,
    cutoff_overrides: dict[str, datetime] | None = None,
) -> dict[str, dict[str, float]]:
    """Experimental ratings. League Elo inside variant A is a separate engine."""
    if not config.include_cross_elo:
        return {}
    delay = timedelta(hours=config.result_availability_delay_hours)
    results: list[EloMatch] = []
    targets: list[EloTarget] = []
    for match in matches:
        if match.competition_id in config.target_competition_ids and match.kickoff_precision == "INSTANT":
            targets.append(
                EloTarget(
                    match_id=match.match_id,
                    season_id=match.season_id,
                    cutoff=(
                        cutoff_overrides[match.match_id]
                        if cutoff_overrides is not None and match.match_id in cutoff_overrides
                        else prediction_cutoff(match.kickoff_time, config.cutoff_hours)
                    ),
                    home_team_id=match.home_team_id,
                    away_team_id=match.away_team_id,
                )
            )
        if not _context_match(match, config) or not _usable_score(match, config):
            continue
        if match.kickoff_precision != "INSTANT" or match.status != "FINISHED":
            continue
        assert match.home_goals is not None and match.away_goals is not None
        neutral = bool(match.neutral_venue or match.no_home_away)
        results.append(
            EloMatch(
                match_id=match.match_id,
                season_id=match.season_id,
                result_available_at=match.kickoff_time + delay,
                home_team_id=match.home_team_id,
                away_team_id=match.away_team_id,
                home_goals=match.home_goals,
                away_goals=match.away_goals,
                home_advantage=0.0 if neutral else None,
            )
        )
    engine = EloEngine(
        initial_rating=config.elo_initial_rating,
        k_factor=config.elo_k_factor,
        home_advantage=config.elo_home_advantage,
    )
    ratings = engine.ratings_as_of(results, targets)
    seen_before: dict[str, list[datetime]] = defaultdict(list)
    for result in results:
        seen_before[result.home_team_id].append(result.result_available_at)
        seen_before[result.away_team_id].append(result.result_available_at)
    payload: dict[str, dict[str, float]] = {}
    for target in targets:
        rating = ratings[target.match_id]
        payload[target.match_id] = {
            "home_elo_all_comp": rating.home_elo,
            "away_elo_all_comp": rating.away_elo,
            "elo_difference_all_comp": rating.elo_difference,
            "home_elo_all_comp_is_prior": float(not any(instant < target.cutoff for instant in seen_before[target.home_team_id])),
            "away_elo_all_comp_is_prior": float(not any(instant < target.cutoff for instant in seen_before[target.away_team_id])),
        }
    return payload


def _before(fixtures: list[ContextFixture], cutoff: datetime, match_id: str) -> list[ContextFixture]:
    return [
        fixture
        for fixture in fixtures
        if fixture.match_id != match_id and fixture.available_at < cutoff
    ]


def _context_match(match: MatchRecord, config: CrossCompetitionConfig) -> bool:
    category = match.competition_category
    if category is None and match.competition_id in config.target_competition_ids:
        category = "DOMESTIC_LEAGUE"
    return category in config.context_categories


def _category(match: MatchRecord, config: CrossCompetitionConfig) -> str:
    if match.competition_category:
        return match.competition_category
    if match.competition_id in config.target_competition_ids:
        return "DOMESTIC_LEAGUE"
    raise RuntimeError(f"Match {match.match_id} has no competition category")


def _usable_score(match: MatchRecord, config: CrossCompetitionConfig) -> bool:
    if match.home_goals is None or match.away_goals is None:
        return False
    if match.score_semantics in REGULATION_SEMANTICS:
        return True
    return match.score_semantics is None and _category(match, config) == "DOMESTIC_LEAGUE"


def _stat_index(statistics: list[TeamMatchStatistic], provider: str) -> dict[tuple[str, str], TeamMatchStatistic]:
    index: dict[tuple[str, str], TeamMatchStatistic] = {}
    for stat in statistics:
        if stat.data_source_identifier != provider:
            continue
        index[(stat.match_id, stat.team_id)] = stat
    return index


def _prefix(side: str, values: dict[str, float | int | None]) -> dict[str, float | int | None]:
    renamed = {
        "rest_days_all_comp": f"{side}_rest_days_all_comp",
        "matches_last_7_all_comp": f"{side}_matches_last_7_all_comp",
        "matches_last_14_all_comp": f"{side}_matches_last_14_all_comp",
        "matches_last_30_all_comp": f"{side}_matches_last_30_all_comp",
        "matches_last_10_days_all_comp": f"{side}_matches_last_10_days_all_comp",
        "cup_matches_last_14": f"{side}_cup_matches_last_14",
        "european_matches_last_14": f"{side}_european_matches_last_14",
        "domestic_cup_matches_last_14": f"{side}_domestic_cup_matches_last_14",
        "days_since_last_european_match": f"{side}_days_since_last_european_match",
        "days_since_last_cup_match": f"{side}_days_since_last_cup_match",
        "away_matches_last_14_all_comp": f"{side}_away_matches_last_14_all_comp",
        "short_rest_matches_last_10": f"{side}_short_rest_matches_last_10",
        "schedule_sample_count": f"{side}_schedule_sample_count",
        "played_european_before_cutoff": f"{side}_played_european_before_cutoff",
        "played_domestic_cup_before_cutoff": f"{side}_played_domestic_cup_before_cutoff",
        "goals_last_5_all_comp": f"{side}_goals_last_5_all_comp",
        "goals_conceded_last_5_all_comp": f"{side}_goals_conceded_last_5_all_comp",
        "xg_last_5_all_comp": f"{side}_xg_last_5_all_comp",
        "xga_last_5_all_comp": f"{side}_xga_last_5_all_comp",
        "form_last_5_all_comp": f"{side}_form_last_5_all_comp",
        "form_last_10_all_comp": f"{side}_form_last_10_all_comp",
        "recent_cup_win_rate": f"{side}_recent_cup_win_rate",
        "regulation_sample_count_last_5_all_comp": f"{side}_regulation_sample_count_last_5_all_comp",
        "xg_sample_count_last_5_all_comp": f"{side}_xg_sample_count_last_5_all_comp",
        "cup_result_sample_count": f"{side}_cup_result_sample_count",
    }
    output: dict[str, float | int | None] = {}
    for key, value in values.items():
        if key not in renamed:
            raise KeyError(key)
        output[renamed[key]] = value
    return output


def _subtract(left: float | int | None, right: float | int | None) -> float | int | None:
    if left is None or right is None:
        return None
    return left - right


def _same_targets(left: pd.DataFrame, right: pd.DataFrame) -> bool:
    if len(left) != len(right):
        return False
    for column in ("match_id", "prediction_cutoff", "home_goals", "away_goals", "match_result"):
        if list(left[column].astype(str)) != list(right[column].astype(str)):
            return False
    return True


def _metadata(
    matches: list[MatchRecord],
    config: CrossCompetitionConfig,
    league_metadata: dict[str, object],
    full_context: pd.DataFrame,
    generated_at: datetime | None,
) -> dict[str, object]:
    payload = {
        "feature_set": CROSS_COMPETITION_FEATURE_SET,
        "league_feature_schema_version": FEATURE_SCHEMA_VERSION,
        "league_dataset_version": DATASET_VERSION,
        "target_competition_ids": sorted(config.target_competition_ids),
        "context_categories": sorted(config.context_categories),
        "cutoff_hours": config.cutoff_hours,
        "result_availability_delay_hours": config.result_availability_delay_hours,
        "cross_elo": {
            "enabled": config.include_cross_elo,
            "initial_rating": config.elo_initial_rating,
            "k_factor": config.elo_k_factor,
            "home_advantage": config.elo_home_advantage,
            "neutral_home_advantage": 0.0,
            "unknown_scores_excluded": True,
            "status": "experimental",
        },
        "seasons": sorted({match.season_name for match in matches}),
        "competitions": sorted({match.competition_name for match in matches}),
        "rows": int(len(full_context)),
        "context_cup_matches": sum(
            1
            for match in matches
            if match.competition_category in {"DOMESTIC_CUP", "DOMESTIC_LEAGUE_CUP", "EUROPEAN_CUP"}
        ),
        "league_metadata_feature_count": league_metadata.get("feature_count"),
        "fingerprint": _fingerprint(full_context),
        "generated_at": (generated_at or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat(),
        "phase3_test_period_status": "exposed_by_prior_evaluation",
    }
    return payload


def _fingerprint(frame: pd.DataFrame) -> str:
    ordered = frame.sort_values(["kickoff_time", "match_id"])
    encoded = json.dumps(ordered.astype(str).to_dict(orient="list"), sort_keys=True)
    return hashlib.sha256(encoded.encode()).hexdigest()
