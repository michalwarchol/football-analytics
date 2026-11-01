"""Independent feature arithmetic.

These functions recompute selected features from match rows. They do not call
the feature package. Dataset values are compared with the results.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta

from football_analytics_ml.data.schemas import MatchRecord, TeamMatchStatistic

REGULATION_SEMANTICS = frozenset({"REGULATION", "AFTER_EXTRA_TIME", "SHOOTOUT"})
CUP_CATEGORIES = frozenset({"DOMESTIC_CUP", "DOMESTIC_LEAGUE_CUP", "EUROPEAN_CUP"})
EUROPEAN_CATEGORIES = frozenset({"EUROPEAN_CUP"})
DOMESTIC_CUP_CATEGORIES = frozenset({"DOMESTIC_CUP", "DOMESTIC_LEAGUE_CUP"})


@dataclass(frozen=True)
class HistoryRow:
    match_id: str
    kickoff_time: datetime
    available_at: datetime
    season_id: str
    is_home: bool
    neutral: bool
    category: str
    score_semantics: str | None
    goals_scored: int | None
    goals_conceded: int | None
    xg: float | None
    xga: float | None
    shots: int | None


@dataclass(frozen=True)
class EloResult:
    match_id: str
    season_id: str
    available_at: datetime
    home_team_id: str
    away_team_id: str
    home_goals: int
    away_goals: int
    home_advantage: float | None = None


@dataclass(frozen=True)
class EloTarget:
    match_id: str
    season_id: str
    cutoff: datetime
    home_team_id: str
    away_team_id: str


def cutoff_instant(kickoff: datetime, cutoff_hours: float) -> datetime:
    return kickoff - timedelta(hours=cutoff_hours)


def history_limit(kickoff: datetime, cutoff_hours: float, delay_hours: float) -> datetime:
    return cutoff_instant(kickoff, cutoff_hours) - timedelta(hours=delay_hours)


def league_history(
    matches: list[MatchRecord],
    statistics: dict[tuple[str, str], TeamMatchStatistic],
    *,
    team_id: str,
    kickoff: datetime,
    exclude_match_id: str,
    cutoff_hours: float,
    delay_hours: float,
    competition_ids: frozenset[str],
) -> list[HistoryRow]:
    limit = history_limit(kickoff, cutoff_hours, delay_hours)
    rows: list[HistoryRow] = []
    for match in matches:
        if match.competition_id not in competition_ids:
            continue
        if match.match_id == exclude_match_id or match.kickoff_time >= limit:
            continue
        if not _league_label(match):
            continue
        if team_id not in {match.home_team_id, match.away_team_id}:
            continue
        rows.append(_row(match, statistics, team_id, delay_hours, "DOMESTIC_LEAGUE"))
    rows.sort(key=lambda item: (item.kickoff_time, item.match_id))
    return rows


def context_history(
    matches: list[MatchRecord],
    statistics: dict[tuple[str, str], TeamMatchStatistic],
    *,
    team_id: str,
    cutoff: datetime,
    exclude_match_id: str,
    delay_hours: float,
    categories: frozenset[str],
    target_competition_ids: frozenset[str],
) -> list[HistoryRow]:
    rows: list[HistoryRow] = []
    for match in matches:
        category = _category(match, target_competition_ids)
        if category not in categories:
            continue
        if match.kickoff_precision != "INSTANT" or match.status != "FINISHED":
            continue
        available = match.kickoff_time + timedelta(hours=delay_hours)
        if match.match_id == exclude_match_id or not available < cutoff:
            continue
        if team_id not in {match.home_team_id, match.away_team_id}:
            continue
        rows.append(_row(match, statistics, team_id, delay_hours, category))
    rows.sort(key=lambda item: (item.kickoff_time, item.match_id))
    return rows


def mean_goals(rows: list[HistoryRow], window: int, *, scored: bool) -> tuple[float | None, int]:
    selected = rows[-window:]
    if not selected:
        return None, 0
    values = [item.goals_scored if scored else item.goals_conceded for item in selected]
    if any(value is None for value in values):
        return None, sum(value is not None for value in values)
    return sum(float(value) for value in values if value is not None) / len(values), len(values)


def complete_mean(values: list[float | None]) -> tuple[float | None, int]:
    present = [float(value) for value in values if value is not None]
    if len(present) != len(values) or not present:
        return None, len(present)
    return sum(present) / len(present), len(present)


def form_points(rows: list[HistoryRow], window: int) -> float | None:
    selected = [row for row in rows if row.goals_scored is not None and row.goals_conceded is not None][-window:]
    if not selected:
        return None
    weights = [float(index) for index in range(1, len(selected) + 1)]
    total = sum(weights)
    return sum(weight * _points(row) for weight, row in zip(weights, selected, strict=True)) / total


def rest_days(rows: list[HistoryRow], kickoff: datetime) -> float | None:
    if not rows:
        return None
    previous = max(rows, key=lambda item: (item.kickoff_time, item.match_id))
    return (kickoff - previous.kickoff_time).total_seconds() / 86400.0


def matches_within(rows: list[HistoryRow], kickoff: datetime, days: int, *, categories: frozenset[str] | None = None) -> int | None:
    if not rows:
        return None
    start = kickoff - timedelta(days=days)
    total = 0
    for row in rows:
        if not (start <= row.kickoff_time < kickoff):
            continue
        if categories is not None and row.category not in categories:
            continue
        total += 1
    return total


def played_category(rows: list[HistoryRow], categories: frozenset[str]) -> int | None:
    if not rows:
        return None
    return int(any(row.category in categories for row in rows))


def regulation_rows(rows: list[HistoryRow]) -> list[HistoryRow]:
    kept: list[HistoryRow] = []
    for row in rows:
        if row.goals_scored is None or row.goals_conceded is None:
            continue
        if row.score_semantics in REGULATION_SEMANTICS:
            kept.append(row)
            continue
        if row.score_semantics is None and row.category == "DOMESTIC_LEAGUE":
            kept.append(row)
    return kept


def elo_ratings(
    results: list[EloResult],
    targets: list[EloTarget],
    *,
    initial: float = 1500.0,
    k_factor: float = 20.0,
    home_advantage: float = 100.0,
    offseason_regression: float = 0.0,
) -> dict[str, tuple[float, float]]:
    groups = _groups(results)
    state: dict[str, tuple[float, str]] = {}
    index = 0
    ratings: dict[str, tuple[float, float]] = {}
    for target in sorted(targets, key=lambda item: (item.cutoff, item.match_id)):
        while index < len(groups) and groups[index][0].available_at < target.cutoff:
            _apply(state, groups[index], initial, k_factor, home_advantage, offseason_regression)
            index += 1
        home = _rating(state, target.home_team_id, target.season_id, initial, offseason_regression)
        away = _rating(state, target.away_team_id, target.season_id, initial, offseason_regression)
        ratings[target.match_id] = (home, away)
    return ratings


def statistic_index(statistics: list[TeamMatchStatistic], provider: str) -> dict[tuple[str, str], TeamMatchStatistic]:
    index: dict[tuple[str, str], TeamMatchStatistic] = {}
    duplicates: list[tuple[str, str]] = []
    for stat in statistics:
        if stat.data_source_identifier != provider:
            continue
        key = (stat.match_id, stat.team_id)
        if key in index:
            duplicates.append(key)
            continue
        index[key] = stat
    if duplicates:
        raise ValueError(f"Duplicate statistics for {len(duplicates)} match/team pairs")
    return index


def _league_label(match: MatchRecord) -> bool:
    if match.kickoff_time.tzinfo is None or match.home_team_id == match.away_team_id:
        return False
    if match.kickoff_precision != "INSTANT" or match.status != "FINISHED":
        return False
    if match.home_goals is None or match.away_goals is None:
        return False
    return match.home_goals >= 0 and match.away_goals >= 0


def _category(match: MatchRecord, target_competition_ids: frozenset[str]) -> str | None:
    if match.competition_category:
        return match.competition_category
    if match.competition_id in target_competition_ids:
        return "DOMESTIC_LEAGUE"
    return None


def _row(
    match: MatchRecord,
    statistics: dict[tuple[str, str], TeamMatchStatistic],
    team_id: str,
    delay_hours: float,
    category: str,
) -> HistoryRow:
    is_home = team_id == match.home_team_id
    stat = statistics.get((match.match_id, team_id))
    scored = match.home_goals if is_home else match.away_goals
    conceded = match.away_goals if is_home else match.home_goals
    return HistoryRow(
        match_id=match.match_id,
        kickoff_time=match.kickoff_time,
        available_at=match.kickoff_time + timedelta(hours=delay_hours),
        season_id=match.season_id,
        is_home=is_home,
        neutral=bool(match.neutral_venue or match.no_home_away),
        category=category,
        score_semantics=match.score_semantics,
        goals_scored=scored,
        goals_conceded=conceded,
        xg=None if stat is None else stat.xg,
        xga=None if stat is None else stat.xga,
        shots=None if stat is None else stat.shots,
    )


def _points(row: HistoryRow) -> int:
    assert row.goals_scored is not None and row.goals_conceded is not None
    if row.goals_scored > row.goals_conceded:
        return 3
    if row.goals_scored == row.goals_conceded:
        return 1
    return 0


def _groups(results: list[EloResult]) -> list[list[EloResult]]:
    ordered = sorted(results, key=lambda item: (item.available_at, item.match_id))
    groups: list[list[EloResult]] = []
    for result in ordered:
        if not groups or groups[-1][0].available_at != result.available_at:
            groups.append([result])
        else:
            groups[-1].append(result)
    return groups


def _rating(
    state: dict[str, tuple[float, str]],
    team_id: str,
    season_id: str,
    initial: float,
    regression: float,
) -> float:
    current = state.get(team_id)
    if current is None:
        return initial
    rating, previous_season = current
    if previous_season == season_id or regression == 0:
        return rating
    return initial + (1.0 - regression) * (rating - initial)


def _apply(
    state: dict[str, tuple[float, str]],
    group: list[EloResult],
    initial: float,
    k_factor: float,
    home_advantage: float,
    regression: float,
) -> None:
    prepared: list[tuple[EloResult, float, float]] = []
    for result in group:
        prepared.append(
            (
                result,
                _rating(state, result.home_team_id, result.season_id, initial, regression),
                _rating(state, result.away_team_id, result.season_id, initial, regression),
            )
        )
    deltas: dict[str, float] = {}
    base: dict[str, float] = {}
    seasons: dict[str, str] = {}
    for result, home_pre, away_pre in prepared:
        advantage = home_advantage if result.home_advantage is None else result.home_advantage
        expected = 1.0 / (1.0 + 10.0 ** (-((home_pre + advantage) - away_pre) / 400.0))
        home_actual, away_actual = _actual(result.home_goals, result.away_goals)
        deltas[result.home_team_id] = deltas.get(result.home_team_id, 0.0) + k_factor * (home_actual - expected)
        deltas[result.away_team_id] = deltas.get(result.away_team_id, 0.0) + k_factor * (away_actual - (1.0 - expected))
        base.setdefault(result.home_team_id, home_pre)
        base.setdefault(result.away_team_id, away_pre)
        seasons[result.home_team_id] = result.season_id
        seasons[result.away_team_id] = result.season_id
    for team_id, delta in deltas.items():
        state[team_id] = (base[team_id] + delta, seasons[team_id])


def _actual(home_goals: int, away_goals: int) -> tuple[float, float]:
    if home_goals > away_goals:
        return 1.0, 0.0
    if home_goals < away_goals:
        return 0.0, 1.0
    return 0.5, 0.5
