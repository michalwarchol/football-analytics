"""Rolling team statistics from matches already filtered to a prediction cutoff.

Windows are "up to N" most recent eligible matches. Fewer than N matches do not
produce a fabricated full-window rate: the sample count is the number of
matches actually used, and rate features are null when that number is zero.

Shots, corners, and expected goals use a complete window. If any selected
match lacks the statistic, the average is null. The accompanying sample count
is how many values were present. A missing value is never replaced with zero.
"""

from collections.abc import Sequence
from dataclasses import dataclass

from football_analytics_ml.features.history import TeamMatchView


@dataclass(frozen=True)
class RollingStats:
    matches: int
    avg_goals_scored: float | None
    avg_goals_conceded: float | None
    avg_points: float | None
    avg_goal_difference: float | None
    win_pct: float | None
    draw_pct: float | None
    loss_pct: float | None
    avg_shots: float | None
    shots_sample_count: int
    avg_shots_on_target: float | None
    shots_on_target_sample_count: int
    avg_corners: float | None
    corners_sample_count: int
    avg_xg: float | None
    xg_sample_count: int
    avg_xga: float | None
    xga_sample_count: int
    avg_xg_difference: float | None
    xg_difference_sample_count: int


def rolling_stats(history: Sequence[TeamMatchView], window: int | None) -> RollingStats:
    """Summarize the most recent ``window`` matches. ``None`` uses the whole history.

    ``history`` must be chronological, oldest first, and must already exclude
    the match being predicted and anything not knowable at the cutoff.
    """
    if window is not None and window < 1:
        raise ValueError("window must be a positive integer")
    selected = list(history) if window is None else list(history[-window:])
    return _summarize(selected)


def empty_rolling_stats() -> RollingStats:
    return _summarize(())


def _summarize(matches: Sequence[TeamMatchView]) -> RollingStats:
    count = len(matches)
    if count == 0:
        return RollingStats(
            matches=0,
            avg_goals_scored=None,
            avg_goals_conceded=None,
            avg_points=None,
            avg_goal_difference=None,
            win_pct=None,
            draw_pct=None,
            loss_pct=None,
            avg_shots=None,
            shots_sample_count=0,
            avg_shots_on_target=None,
            shots_on_target_sample_count=0,
            avg_corners=None,
            corners_sample_count=0,
            avg_xg=None,
            xg_sample_count=0,
            avg_xga=None,
            xga_sample_count=0,
            avg_xg_difference=None,
            xg_difference_sample_count=0,
        )

    goals_scored = [match.goals_scored for match in matches]
    goals_conceded = [match.goals_conceded for match in matches]
    points = [match.points for match in matches]
    wins = sum(match.outcome == "W" for match in matches)
    draws = sum(match.outcome == "D" for match in matches)
    losses = sum(match.outcome == "L" for match in matches)
    shots = _complete_mean([match.shots for match in matches])
    shots_on_target = _complete_mean([match.shots_on_target for match in matches])
    corners = _complete_mean([match.corners for match in matches])
    xg = _complete_mean([match.xg for match in matches])
    xga = _complete_mean([match.xga for match in matches])
    xg_difference = _complete_mean(
        [
            None if match.xg is None or match.xga is None else match.xg - match.xga
            for match in matches
        ]
    )
    return RollingStats(
        matches=count,
        avg_goals_scored=sum(goals_scored) / count,
        avg_goals_conceded=sum(goals_conceded) / count,
        avg_points=sum(points) / count,
        avg_goal_difference=sum(scored - conceded for scored, conceded in zip(goals_scored, goals_conceded, strict=True))
        / count,
        win_pct=wins / count,
        draw_pct=draws / count,
        loss_pct=losses / count,
        avg_shots=shots[0],
        shots_sample_count=shots[1],
        avg_shots_on_target=shots_on_target[0],
        shots_on_target_sample_count=shots_on_target[1],
        avg_corners=corners[0],
        corners_sample_count=corners[1],
        avg_xg=xg[0],
        xg_sample_count=xg[1],
        avg_xga=xga[0],
        xga_sample_count=xga[1],
        avg_xg_difference=xg_difference[0],
        xg_difference_sample_count=xg_difference[1],
    )


def _complete_mean(values: Sequence[float | int | None]) -> tuple[float | None, int]:
    """Mean only when every value is present. The second item is the present count."""
    present = [float(value) for value in values if value is not None]
    if len(present) != len(values) or not present:
        return None, len(present)
    return sum(present) / len(present), len(present)
