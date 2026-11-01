"""Schedule and performance context from competitions other than the target league.

Schedule features need a kickoff and a participant. They do not need a score.
Performance features need a regulation-time score. Unknown score semantics and
extra-time totals are left out of goal, xG, and form features.

A team with no eligible prior fixture has null schedule features. Zero is used
only after at least one prior fixture exists and the requested window is empty.
"""

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta

from football_analytics_ml.features.form import weighted_form
from football_analytics_ml.features.history import TeamMatchView
from football_analytics_ml.features.rolling import rolling_stats

EUROPEAN_CATEGORIES = frozenset({"EUROPEAN_CUP"})
DOMESTIC_CUP_CATEGORIES = frozenset({"DOMESTIC_CUP", "DOMESTIC_LEAGUE_CUP"})
CUP_CATEGORIES = EUROPEAN_CATEGORIES | DOMESTIC_CUP_CATEGORIES
REGULATION_SEMANTICS = frozenset({"REGULATION", "AFTER_EXTRA_TIME", "SHOOTOUT"})
SHORT_REST_DAYS = 4.0


@dataclass(frozen=True)
class ContextFixture:
    match_id: str
    kickoff_time: datetime
    available_at: datetime
    competition_category: str
    is_home: bool
    neutral: bool
    score_semantics: str | None
    goals_scored: int | None
    goals_conceded: int | None
    xg: float | None = None
    xga: float | None = None

    @property
    def counts_as_away(self) -> bool:
        return not self.is_home and not self.neutral


def schedule_features(fixtures: Sequence[ContextFixture], kickoff_time: datetime) -> dict[str, float | int | None]:
    """Features for one team. The caller has already applied the cutoff."""
    if kickoff_time.tzinfo is None:
        raise ValueError("kickoff_time must be timezone-aware")
    if not fixtures:
        return _empty_schedule()
    ordered = sorted(fixtures, key=lambda item: (item.kickoff_time, item.match_id))
    previous = ordered[-1]
    rest_days = (kickoff_time - previous.kickoff_time).total_seconds() / 86400.0
    return {
        "rest_days_all_comp": rest_days,
        "matches_last_7_all_comp": _count_window(ordered, kickoff_time, 7),
        "matches_last_14_all_comp": _count_window(ordered, kickoff_time, 14),
        "matches_last_30_all_comp": _count_window(ordered, kickoff_time, 30),
        "matches_last_10_days_all_comp": _count_window(ordered, kickoff_time, 10),
        "cup_matches_last_14": _count_window(ordered, kickoff_time, 14, CUP_CATEGORIES),
        "european_matches_last_14": _count_window(ordered, kickoff_time, 14, EUROPEAN_CATEGORIES),
        "domestic_cup_matches_last_14": _count_window(ordered, kickoff_time, 14, DOMESTIC_CUP_CATEGORIES),
        "days_since_last_european_match": _days_since(ordered, kickoff_time, EUROPEAN_CATEGORIES),
        "days_since_last_cup_match": _days_since(ordered, kickoff_time, CUP_CATEGORIES),
        "away_matches_last_14_all_comp": _count_window(ordered, kickoff_time, 14, away_only=True),
        "short_rest_matches_last_10": _short_rest_count(ordered, kickoff_time),
        "schedule_sample_count": len(ordered),
        "played_european_before_cutoff": int(any(item.competition_category in EUROPEAN_CATEGORIES for item in ordered)),
        "played_domestic_cup_before_cutoff": int(
            any(item.competition_category in DOMESTIC_CUP_CATEGORIES for item in ordered)
        ),
    }


def performance_features(fixtures: Sequence[ContextFixture]) -> dict[str, float | int | None]:
    """Regulation-time rolling features. Missing xG stays missing."""
    usable = [fixture for fixture in fixtures if _regulation_result(fixture)]
    views = [_view(fixture) for fixture in sorted(usable, key=lambda item: (item.kickoff_time, item.match_id))]
    last_5 = rolling_stats(views, 5)
    cup_views = [
        _view(fixture)
        for fixture in sorted(usable, key=lambda item: (item.kickoff_time, item.match_id))
        if fixture.competition_category in CUP_CATEGORIES
    ]
    recent_cups = cup_views[-10:]
    cup_rate = None if not recent_cups else sum(view.outcome == "W" for view in recent_cups) / len(recent_cups)
    return {
        "goals_last_5_all_comp": last_5.avg_goals_scored,
        "goals_conceded_last_5_all_comp": last_5.avg_goals_conceded,
        "xg_last_5_all_comp": last_5.avg_xg,
        "xga_last_5_all_comp": last_5.avg_xga,
        "form_last_5_all_comp": weighted_form(views, 5),
        "form_last_10_all_comp": weighted_form(views, 10),
        "recent_cup_win_rate": cup_rate,
        "regulation_sample_count_last_5_all_comp": last_5.matches,
        "xg_sample_count_last_5_all_comp": last_5.xg_sample_count,
        "cup_result_sample_count": len(recent_cups),
    }


def _empty_schedule() -> dict[str, float | int | None]:
    return {
        "rest_days_all_comp": None,
        "matches_last_7_all_comp": None,
        "matches_last_14_all_comp": None,
        "matches_last_30_all_comp": None,
        "matches_last_10_days_all_comp": None,
        "cup_matches_last_14": None,
        "european_matches_last_14": None,
        "domestic_cup_matches_last_14": None,
        "days_since_last_european_match": None,
        "days_since_last_cup_match": None,
        "away_matches_last_14_all_comp": None,
        "short_rest_matches_last_10": None,
        "schedule_sample_count": None,
        "played_european_before_cutoff": None,
        "played_domestic_cup_before_cutoff": None,
    }


def _count_window(
    fixtures: Sequence[ContextFixture],
    kickoff_time: datetime,
    days: int,
    categories: frozenset[str] | None = None,
    *,
    away_only: bool = False,
) -> int:
    start = kickoff_time - timedelta(days=days)
    total = 0
    for fixture in fixtures:
        if not (start <= fixture.kickoff_time < kickoff_time):
            continue
        if categories is not None and fixture.competition_category not in categories:
            continue
        if away_only and not fixture.counts_as_away:
            continue
        total += 1
    return total


def _days_since(fixtures: Sequence[ContextFixture], kickoff_time: datetime, categories: frozenset[str]) -> float | None:
    selected = [fixture for fixture in fixtures if fixture.competition_category in categories]
    if not selected:
        return None
    latest = max(selected, key=lambda item: (item.kickoff_time, item.match_id))
    return (kickoff_time - latest.kickoff_time).total_seconds() / 86400.0


def _short_rest_count(fixtures: Sequence[ContextFixture], kickoff_time: datetime) -> int:
    start = kickoff_time - timedelta(days=10)
    count = 0
    for index, fixture in enumerate(fixtures):
        if not (start <= fixture.kickoff_time < kickoff_time):
            continue
        if index == 0:
            continue
        gap_days = (fixture.kickoff_time - fixtures[index - 1].kickoff_time).total_seconds() / 86400.0
        if gap_days < SHORT_REST_DAYS:
            count += 1
    return count


def _regulation_result(fixture: ContextFixture) -> bool:
    if fixture.goals_scored is None or fixture.goals_conceded is None:
        return False
    if fixture.score_semantics in REGULATION_SEMANTICS:
        return True
    return fixture.score_semantics is None and fixture.competition_category == "DOMESTIC_LEAGUE"


def _view(fixture: ContextFixture) -> TeamMatchView:
    assert fixture.goals_scored is not None and fixture.goals_conceded is not None
    return TeamMatchView(
        match_id=fixture.match_id,
        competition_id=fixture.competition_category,
        season_id="",
        kickoff_time=fixture.kickoff_time,
        is_home=fixture.is_home and not fixture.neutral,
        goals_scored=fixture.goals_scored,
        goals_conceded=fixture.goals_conceded,
        xg=fixture.xg,
        xga=fixture.xga,
    )
