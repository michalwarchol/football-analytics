"""Chronological Elo ratings.

Home advantage is added only while computing the expected score. Stored
``home_elo`` and ``away_elo`` are venue-neutral ratings. ``elo_difference`` is
``home_elo - away_elo`` and does not include the home-advantage constant.

Ratings update after a result becomes available, not at the prediction cutoff.
Matches that share a result-availability timestamp are scored from the same
pre-match ratings, so they cannot move each other.

A team with no prior eligible result starts at ``initial_rating``. That includes
a newly promoted team. Promotion is not inferred from later seasons.

``offseason_regression`` is the fraction of the gap to ``initial_rating`` removed
when a team plays in a new season. Zero keeps the rating unchanged across
seasons. The default is zero so season boundaries do not wipe history. The
value is a configuration choice, not a fit on the full dataset.

Parameters must be selected from training rows only in a later phase.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class EloMatch:
    match_id: str
    season_id: str
    result_available_at: datetime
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


@dataclass(frozen=True)
class PreMatchElo:
    home_elo: float
    away_elo: float
    elo_difference: float


@dataclass(frozen=True)
class EloHistoryRow:
    match_id: str
    team_id: str
    season_id: str
    pre_match_rating: float
    post_match_rating: float


@dataclass
class _TeamState:
    rating: float
    season_id: str


class EloEngine:
    def __init__(
        self,
        *,
        initial_rating: float = 1500.0,
        k_factor: float = 20.0,
        home_advantage: float = 100.0,
        offseason_regression: float = 0.0,
    ) -> None:
        if k_factor <= 0:
            raise ValueError("k_factor must be positive")
        if not 0 <= offseason_regression <= 1:
            raise ValueError("offseason_regression must be between 0 and 1")
        self.initial_rating = float(initial_rating)
        self.k_factor = float(k_factor)
        self.home_advantage = float(home_advantage)
        self.offseason_regression = float(offseason_regression)

    def ratings_as_of(
        self,
        results: Sequence[EloMatch],
        targets: Sequence[EloTarget],
    ) -> dict[str, PreMatchElo]:
        """Pre-match ratings for each target using results available before its cutoff."""
        groups = _availability_groups(results)
        ordered_targets = sorted(targets, key=lambda target: (target.cutoff, target.match_id))
        state: dict[str, _TeamState] = {}
        group_index = 0
        ratings: dict[str, PreMatchElo] = {}
        for target in ordered_targets:
            while group_index < len(groups) and groups[group_index][0].result_available_at < target.cutoff:
                self._apply_group(state, groups[group_index])
                group_index += 1
            home = self._rating_for_season(state.get(target.home_team_id), target.season_id)
            away = self._rating_for_season(state.get(target.away_team_id), target.season_id)
            ratings[target.match_id] = PreMatchElo(home, away, home - away)
        return ratings

    def rating_history(self, results: Sequence[EloMatch]) -> list[EloHistoryRow]:
        """Pre- and post-match ratings for every result, in availability order."""
        state: dict[str, _TeamState] = {}
        history: list[EloHistoryRow] = []
        for group in _availability_groups(results):
            history.extend(self._apply_group(state, group))
        return history

    def _rating_for_season(self, state: _TeamState | None, season_id: str) -> float:
        if state is None:
            return self.initial_rating
        if state.season_id == season_id or self.offseason_regression == 0:
            return state.rating
        return self.initial_rating + (1.0 - self.offseason_regression) * (state.rating - self.initial_rating)

    def _apply_group(self, state: dict[str, _TeamState], group: Sequence[EloMatch]) -> list[EloHistoryRow]:
        prepared: list[tuple[EloMatch, float, float]] = []
        for match in group:
            home_pre = self._rating_for_season(state.get(match.home_team_id), match.season_id)
            away_pre = self._rating_for_season(state.get(match.away_team_id), match.season_id)
            prepared.append((match, home_pre, away_pre))

        deltas: dict[str, float] = {}
        base: dict[str, float] = {}
        seasons: dict[str, str] = {}
        for match, home_pre, away_pre in prepared:
            advantage = self.home_advantage if match.home_advantage is None else match.home_advantage
            expected_home = expected_home_score(home_pre, away_pre, advantage)
            home_actual, away_actual = _actual_scores(match.home_goals, match.away_goals)
            deltas[match.home_team_id] = deltas.get(match.home_team_id, 0.0) + self.k_factor * (
                home_actual - expected_home
            )
            deltas[match.away_team_id] = deltas.get(match.away_team_id, 0.0) + self.k_factor * (
                away_actual - (1.0 - expected_home)
            )
            base.setdefault(match.home_team_id, home_pre)
            base.setdefault(match.away_team_id, away_pre)
            seasons[match.home_team_id] = match.season_id
            seasons[match.away_team_id] = match.season_id

        for team_id, delta in deltas.items():
            state[team_id] = _TeamState(base[team_id] + delta, seasons[team_id])

        rows: list[EloHistoryRow] = []
        for match, home_pre, away_pre in prepared:
            rows.append(
                EloHistoryRow(
                    match_id=match.match_id,
                    team_id=match.home_team_id,
                    season_id=match.season_id,
                    pre_match_rating=home_pre,
                    post_match_rating=state[match.home_team_id].rating,
                )
            )
            rows.append(
                EloHistoryRow(
                    match_id=match.match_id,
                    team_id=match.away_team_id,
                    season_id=match.season_id,
                    pre_match_rating=away_pre,
                    post_match_rating=state[match.away_team_id].rating,
                )
            )
        return rows


def expected_home_score(home_rating: float, away_rating: float, home_advantage: float) -> float:
    """Logistic expected score for the home team after adding home advantage."""
    exponent = -((home_rating + home_advantage) - away_rating) / 400.0
    return 1.0 / (1.0 + 10.0**exponent)


def _actual_scores(home_goals: int, away_goals: int) -> tuple[float, float]:
    if home_goals > away_goals:
        return 1.0, 0.0
    if home_goals < away_goals:
        return 0.0, 1.0
    return 0.5, 0.5


def _availability_groups(results: Sequence[EloMatch]) -> list[list[EloMatch]]:
    ordered = sorted(results, key=lambda match: (match.result_available_at, match.match_id))
    groups: list[list[EloMatch]] = []
    for match in ordered:
        if not groups or groups[-1][0].result_available_at != match.result_available_at:
            groups.append([match])
        else:
            groups[-1].append(match)
    return groups
