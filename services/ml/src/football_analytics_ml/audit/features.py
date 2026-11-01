"""Recalculate selected features from stored matches and compare them with the datasets."""

from __future__ import annotations

import math
from datetime import datetime
from typing import Any

import pandas as pd

from football_analytics_ml.audit.checks import Check, failed, not_checked, passed, sample_ids
from football_analytics_ml.audit.independent import (
    CUP_CATEGORIES,
    DOMESTIC_CUP_CATEGORIES,
    EUROPEAN_CATEGORIES,
    EloResult,
    EloTarget,
    complete_mean,
    context_history,
    cutoff_instant,
    elo_ratings,
    form_points,
    league_history,
    matches_within,
    mean_goals,
    played_category,
    regulation_rows,
    rest_days,
    statistic_index,
)
from football_analytics_ml.audit.load import World
from football_analytics_ml.data.schemas import MatchRecord

SAMPLE_SEASONS = ("2017/2018", "2019/2020", "2021/2022", "2023/2024", "2024/2025")
MEAN_TOLERANCE = 1e-6
ELO_TOLERANCE = 1e-4


def audit_features(world: World, variants: dict[str, pd.DataFrame], metadata: dict[str, Any]) -> tuple[list[Check], dict[str, Any]]:
    if "A" not in variants or "C" not in variants:
        return (
            [not_checked("features.recalculation", "Dataset variants are unavailable, so features were not recalculated.", critical=True)],
            {},
        )
    try:
        stats = statistic_index(world.statistics, "footystats")
    except ValueError as exc:
        return (
            [failed("features.duplicate_statistics", str(exc), recommended_action="Keep one provider row per match and team.")],
            {},
        )
    cutoff_hours = float(metadata.get("cutoff_hours", 24.0))
    delay_hours = float(metadata.get("result_availability_delay_hours", 3.0))
    competition_ids = frozenset(metadata.get("target_competition_ids") or [])
    categories = frozenset(metadata.get("context_categories") or [])
    samples = _samples(variants["A"])
    if not samples:
        return (
            [not_checked("features.recalculation", "No sample match had five prior league matches.", critical=True)],
            {"samples": 0},
        )
    league_ratings = elo_ratings(_league_results(world.matches, competition_ids, delay_hours), _targets(samples, cutoff_hours))
    cross_ratings = elo_ratings(
        _cross_results(world.matches, competition_ids, categories, delay_hours),
        _targets(samples, cutoff_hours),
    )
    discrepancies: list[dict[str, Any]] = []
    compared = 0
    for sample in samples:
        match = _find(world.matches, str(sample["match_id"]))
        if match is None:
            discrepancies.append({"match_id": str(sample["match_id"]), "feature": "*", "reason": "missing from database"})
            continue
        compared += _compare_league(
            discrepancies, sample, match, world.matches, stats, league_ratings, competition_ids, cutoff_hours, delay_hours
        )
        compared += _compare_cross(
            discrepancies,
            sample,
            variants["C"],
            match,
            world.matches,
            stats,
            cross_ratings,
            competition_ids,
            categories,
            cutoff_hours,
            delay_hours,
        )
    payload = {
        "samples": [
            {
                "match_id": str(row["match_id"]),
                "competition": str(row["competition_name"]),
                "season": str(row["season_name"]),
            }
            for row in samples
        ],
        "values_compared": compared,
        "discrepancies": discrepancies,
        "tolerances": {"means": MEAN_TOLERANCE, "elo": ELO_TOLERANCE},
        "availability_delay_hours": delay_hours,
        "availability_is_assumed": True,
    }
    if discrepancies:
        return (
            [
                failed(
                    "features.recalculation",
                    "An independently recalculated feature does not match the generated dataset.",
                    affected_count=len(discrepancies),
                    record_ids=sample_ids([item["match_id"] for item in discrepancies]),
                    evidence={"discrepancies": discrepancies[:30]},
                    recommended_action="Inspect the listed matches. Do not change the feature definition until the source of the difference is known.",
                )
            ],
            payload,
        )
    return (
        [
            passed(
                "features.recalculation",
                "Rolling goals, xG, form, Elo, rest, congestion, and cross-competition samples match the datasets.",
                evidence={"samples": len(samples), "values_compared": compared, "delay_hours_assumed": delay_hours},
            )
        ],
        payload,
    )


def _samples(frame: pd.DataFrame) -> list[pd.Series]:
    work = frame.copy()
    work = work[pd.to_numeric(work["home_sample_count_last_5"], errors="coerce").fillna(0) >= 5]
    work = work[pd.to_numeric(work["away_sample_count_last_5"], errors="coerce").fillna(0) >= 5]
    picked: list[pd.Series] = []
    for _, group in work.groupby(work["competition_name"].astype(str), sort=True):
        seasons = [season for season in SAMPLE_SEASONS if season in set(group["season_name"].astype(str))]
        for season in seasons:
            subset = group[group["season_name"].astype(str) == season].sort_values("match_id")
            if subset.empty:
                continue
            picked.append(subset.iloc[len(subset) // 2])
    return picked


def _compare_league(
    discrepancies: list[dict[str, Any]],
    sample: pd.Series,
    match: MatchRecord,
    matches: list[MatchRecord],
    stats: dict,
    ratings: dict[str, tuple[float, float]],
    competition_ids: frozenset[str],
    cutoff_hours: float,
    delay_hours: float,
) -> int:
    compared = 0
    for side, team_id in (("home", match.home_team_id), ("away", match.away_team_id)):
        history = league_history(
            matches,
            stats,
            team_id=team_id,
            kickoff=match.kickoff_time,
            exclude_match_id=match.match_id,
            cutoff_hours=cutoff_hours,
            delay_hours=delay_hours,
            competition_ids=competition_ids,
        )
        window = history[-5:]
        expectations: dict[str, tuple[Any, float]] = {
            f"{side}_avg_goals_scored_last_5": (mean_goals(history, 5, scored=True)[0], MEAN_TOLERANCE),
            f"{side}_avg_goals_conceded_last_5": (mean_goals(history, 5, scored=False)[0], MEAN_TOLERANCE),
            f"{side}_avg_xg_last_5": (complete_mean([row.xg for row in window])[0], MEAN_TOLERANCE),
            f"{side}_avg_xga_last_5": (complete_mean([row.xga for row in window])[0], MEAN_TOLERANCE),
            f"{side}_form_last_5": (form_points(history, 5), MEAN_TOLERANCE),
            f"{side}_days_since_previous_match": (rest_days(history, match.kickoff_time), MEAN_TOLERANCE),
            f"{side}_matches_last_7_days": (matches_within(history, match.kickoff_time, 7), 0.0),
            f"{side}_matches_last_14_days": (matches_within(history, match.kickoff_time, 14), 0.0),
            f"{side}_matches_last_30_days": (matches_within(history, match.kickoff_time, 30), 0.0),
        }
        for feature, (expected, tolerance) in expectations.items():
            compared += 1
            _record(discrepancies, match.match_id, feature, sample.get(feature), expected, tolerance)
    home, away = ratings[match.match_id]
    for feature, expected in (
        ("home_elo", home),
        ("away_elo", away),
        ("elo_difference", home - away),
    ):
        compared += 1
        _record(discrepancies, match.match_id, feature, sample.get(feature), expected, ELO_TOLERANCE)
    return compared


def _compare_cross(
    discrepancies: list[dict[str, Any]],
    sample: pd.Series,
    full: pd.DataFrame,
    match: MatchRecord,
    matches: list[MatchRecord],
    stats: dict,
    ratings: dict[str, tuple[float, float]],
    competition_ids: frozenset[str],
    categories: frozenset[str],
    cutoff_hours: float,
    delay_hours: float,
) -> int:
    row = full.loc[full["match_id"].astype(str) == match.match_id]
    if row.empty:
        discrepancies.append({"match_id": match.match_id, "feature": "variant_c", "reason": "sample missing from variant C"})
        return 0
    actual_row = row.iloc[0]
    cutoff = cutoff_instant(match.kickoff_time, cutoff_hours)
    compared = 0
    for side, team_id in (("home", match.home_team_id), ("away", match.away_team_id)):
        history = context_history(
            matches,
            stats,
            team_id=team_id,
            cutoff=cutoff,
            exclude_match_id=match.match_id,
            delay_hours=delay_hours,
            categories=categories,
            target_competition_ids=competition_ids,
        )
        usable = regulation_rows(history)
        expectations: dict[str, tuple[Any, float]] = {
            f"{side}_rest_days_all_comp": (rest_days(history, match.kickoff_time), MEAN_TOLERANCE),
            f"{side}_matches_last_7_all_comp": (matches_within(history, match.kickoff_time, 7), 0.0),
            f"{side}_cup_matches_last_14": (matches_within(history, match.kickoff_time, 14, categories=CUP_CATEGORIES), 0.0),
            f"{side}_european_matches_last_14": (
                matches_within(history, match.kickoff_time, 14, categories=EUROPEAN_CATEGORIES),
                0.0,
            ),
            f"{side}_domestic_cup_matches_last_14": (
                matches_within(history, match.kickoff_time, 14, categories=DOMESTIC_CUP_CATEGORIES),
                0.0,
            ),
            f"{side}_played_european_before_cutoff": (played_category(history, EUROPEAN_CATEGORIES), 0.0),
            f"{side}_played_domestic_cup_before_cutoff": (played_category(history, DOMESTIC_CUP_CATEGORIES), 0.0),
            f"{side}_goals_last_5_all_comp": (mean_goals(usable, 5, scored=True)[0], MEAN_TOLERANCE),
            f"{side}_goals_conceded_last_5_all_comp": (mean_goals(usable, 5, scored=False)[0], MEAN_TOLERANCE),
            f"{side}_xg_last_5_all_comp": (complete_mean([item.xg for item in usable[-5:]])[0], MEAN_TOLERANCE),
            f"{side}_form_last_5_all_comp": (form_points(usable, 5), MEAN_TOLERANCE),
        }
        for feature, (expected, tolerance) in expectations.items():
            compared += 1
            _record(discrepancies, match.match_id, feature, actual_row.get(feature), expected, tolerance)
    if match.match_id in ratings:
        home, away = ratings[match.match_id]
        for feature, expected in (("home_elo_all_comp", home), ("away_elo_all_comp", away)):
            compared += 1
            _record(discrepancies, match.match_id, feature, actual_row.get(feature), expected, ELO_TOLERANCE)
    return compared


def _league_results(matches: list[MatchRecord], competition_ids: frozenset[str], delay_hours: float) -> list[EloResult]:
    from datetime import timedelta

    results: list[EloResult] = []
    for match in matches:
        if match.competition_id not in competition_ids or not _scored(match):
            continue
        assert match.home_goals is not None and match.away_goals is not None
        results.append(
            EloResult(
                match.match_id,
                match.season_id,
                match.kickoff_time + timedelta(hours=delay_hours),
                match.home_team_id,
                match.away_team_id,
                match.home_goals,
                match.away_goals,
            )
        )
    return results


def _cross_results(
    matches: list[MatchRecord],
    competition_ids: frozenset[str],
    categories: frozenset[str],
    delay_hours: float,
) -> list[EloResult]:
    from datetime import timedelta

    from football_analytics_ml.audit.independent import REGULATION_SEMANTICS, _category

    results: list[EloResult] = []
    for match in matches:
        category = _category(match, competition_ids)
        if category not in categories or not _scored(match):
            continue
        usable = match.score_semantics in REGULATION_SEMANTICS or (
            match.score_semantics is None and category == "DOMESTIC_LEAGUE"
        )
        if not usable:
            continue
        assert match.home_goals is not None and match.away_goals is not None
        neutral = bool(match.neutral_venue or match.no_home_away)
        results.append(
            EloResult(
                match.match_id,
                match.season_id,
                match.kickoff_time + timedelta(hours=delay_hours),
                match.home_team_id,
                match.away_team_id,
                match.home_goals,
                match.away_goals,
                0.0 if neutral else None,
            )
        )
    return results


def _targets(samples: list[pd.Series], cutoff_hours: float) -> list[EloTarget]:
    targets: list[EloTarget] = []
    for sample in samples:
        kickoff = pd.Timestamp(sample["kickoff_time"]).to_pydatetime()
        targets.append(
            EloTarget(
                str(sample["match_id"]),
                str(sample["season_id"]),
                cutoff_instant(kickoff, cutoff_hours),
                str(sample["home_team_id"]),
                str(sample["away_team_id"]),
            )
        )
    return targets


def _scored(match: MatchRecord) -> bool:
    return (
        match.kickoff_precision == "INSTANT"
        and match.status == "FINISHED"
        and match.home_goals is not None
        and match.away_goals is not None
        and match.home_goals >= 0
        and match.away_goals >= 0
        and match.kickoff_time.tzinfo is not None
        and match.home_team_id != match.away_team_id
    )


def _find(matches: list[MatchRecord], match_id: str) -> MatchRecord | None:
    for match in matches:
        if match.match_id == match_id:
            return match
    return None


def _record(
    discrepancies: list[dict[str, Any]],
    match_id: str,
    feature: str,
    actual: Any,
    expected: Any,
    tolerance: float,
) -> None:
    if _close(actual, expected, tolerance):
        return
    discrepancies.append(
        {
            "match_id": match_id,
            "feature": feature,
            "dataset": None if _missing(actual) else float(actual),
            "independent": None if expected is None else float(expected),
            "tolerance": tolerance,
        }
    )


def _close(actual: Any, expected: Any, tolerance: float) -> bool:
    if _missing(actual) and expected is None:
        return True
    if _missing(actual) or expected is None:
        return False
    return abs(float(actual) - float(expected)) <= tolerance


def _missing(value: Any) -> bool:
    if value is None:
        return True
    try:
        if pd.isna(value):
            return True
    except (TypeError, ValueError):
        return False
    try:
        return not math.isfinite(float(value))
    except (TypeError, ValueError):
        return False
