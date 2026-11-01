"""Assemble one match's feature columns from cutoff-limited history."""

from datetime import datetime

from football_analytics_ml.features.attack import away_attack_profile, home_attack_profile
from football_analytics_ml.features.defense import average_goals_conceded, average_xga
from football_analytics_ml.features.form import weighted_form
from football_analytics_ml.features.history import TeamMatchView
from football_analytics_ml.features.registry import FEATURE_NAMES
from football_analytics_ml.features.rolling import RollingStats, rolling_stats
from football_analytics_ml.features.schedule import ScheduleBlock, schedule_block


def build_feature_columns(
    *,
    home_history: list[TeamMatchView],
    away_history: list[TeamMatchView],
    kickoff_time: datetime,
    home_elo: float,
    away_elo: float,
    form_weighting: str,
    home_published_ppg: float | None,
    away_published_ppg: float | None,
) -> dict[str, object]:
    """Return exactly the registry columns. Targets are not included."""
    home_5 = rolling_stats(home_history, 5)
    away_5 = rolling_stats(away_history, 5)
    home_10 = rolling_stats(home_history, 10)
    away_10 = rolling_stats(away_history, 10)
    home_3 = rolling_stats(home_history, 3)
    away_3 = rolling_stats(away_history, 3)
    home_venue = home_attack_profile(home_history)
    away_venue = away_attack_profile(away_history)
    home_schedule = schedule_block(home_history, kickoff_time)
    away_schedule = schedule_block(away_history, kickoff_time)
    home_form_5 = weighted_form(home_history, 5, strategy=form_weighting)
    away_form_5 = weighted_form(away_history, 5, strategy=form_weighting)

    # Defense helpers are the supported way to read conceded goals and xGA.
    # They share the rolling implementation, so they match the window stats.
    home_conceded, _ = average_goals_conceded(home_history, 5)
    away_conceded, _ = average_goals_conceded(away_history, 5)
    home_xga, _ = average_xga(home_history, 5)
    away_xga, _ = average_xga(away_history, 5)

    row: dict[str, object] = {
        "home_elo": home_elo,
        "away_elo": away_elo,
        "elo_difference": home_elo - away_elo,
        "home_form_last_5": home_form_5,
        "away_form_last_5": away_form_5,
        "home_form_last_10": weighted_form(home_history, 10, strategy=form_weighting),
        "away_form_last_10": weighted_form(away_history, 10, strategy=form_weighting),
        "form_difference": _subtract(home_form_5, away_form_5),
        "home_published_overall_ppg": home_published_ppg,
        "away_published_overall_ppg": away_published_ppg,
    }
    _put_window(row, "home", 5, home_5, detailed=True)
    _put_window(row, "away", 5, away_5, detailed=True)
    row["home_avg_goals_conceded_last_5"] = home_conceded
    row["away_avg_goals_conceded_last_5"] = away_conceded
    row["home_avg_xga_last_5"] = home_xga
    row["away_avg_xga_last_5"] = away_xga
    _put_window(row, "home", 10, home_10, detailed=False)
    _put_window(row, "away", 10, away_10, detailed=False)
    _put_window(row, "home", 3, home_3, detailed=False)
    _put_window(row, "away", 3, away_3, detailed=False)
    row.update(
        {
            "home_team_home_win_pct": home_venue.win_pct,
            "away_team_away_win_pct": away_venue.win_pct,
            "home_team_home_avg_goals_scored": home_venue.avg_goals_scored,
            "away_team_away_avg_goals_scored": away_venue.avg_goals_scored,
            "home_home_sample_count": home_venue.matches,
            "away_away_sample_count": away_venue.matches,
        }
    )
    _put_schedule(row, "home", home_schedule)
    _put_schedule(row, "away", away_schedule)
    row["rest_days_difference"] = _subtract(home_schedule.days_since_previous_match, away_schedule.days_since_previous_match)
    row["matches_last_7_days_difference"] = _subtract(
        home_schedule.matches_last_7_days,
        away_schedule.matches_last_7_days,
    )
    missing = [name for name in FEATURE_NAMES if name not in row]
    extra = [name for name in row if name not in FEATURE_NAMES]
    if missing or extra:
        raise RuntimeError(f"Feature columns drifted from the registry. Missing={missing}. Extra={extra}.")
    return {name: row[name] for name in FEATURE_NAMES}


def _put_window(row: dict[str, object], side: str, window: int, stats: RollingStats, *, detailed: bool) -> None:
    row[f"{side}_avg_goals_scored_last_{window}"] = stats.avg_goals_scored
    row[f"{side}_sample_count_last_{window}"] = stats.matches
    if not detailed:
        return
    row[f"{side}_avg_goals_conceded_last_{window}"] = stats.avg_goals_conceded
    row[f"{side}_avg_points_last_{window}"] = stats.avg_points
    row[f"{side}_goal_difference_last_{window}"] = stats.avg_goal_difference
    row[f"{side}_win_pct_last_{window}"] = stats.win_pct
    row[f"{side}_draw_pct_last_{window}"] = stats.draw_pct
    row[f"{side}_loss_pct_last_{window}"] = stats.loss_pct
    row[f"{side}_avg_shots_last_{window}"] = stats.avg_shots
    row[f"{side}_avg_shots_on_target_last_{window}"] = stats.avg_shots_on_target
    row[f"{side}_avg_corners_last_{window}"] = stats.avg_corners
    row[f"{side}_shots_sample_count_last_{window}"] = stats.shots_sample_count
    row[f"{side}_avg_xg_last_{window}"] = stats.avg_xg
    row[f"{side}_avg_xga_last_{window}"] = stats.avg_xga
    row[f"{side}_xg_difference_last_{window}"] = stats.avg_xg_difference
    row[f"{side}_xg_sample_count_last_{window}"] = stats.xg_sample_count


def _put_schedule(row: dict[str, object], side: str, block: ScheduleBlock) -> None:
    row[f"{side}_days_since_previous_match"] = block.days_since_previous_match
    row[f"{side}_matches_last_7_days"] = block.matches_last_7_days
    row[f"{side}_matches_last_14_days"] = block.matches_last_14_days
    row[f"{side}_matches_last_30_days"] = block.matches_last_30_days


def _subtract(left: float | int | None, right: float | int | None) -> float | int | None:
    if left is None or right is None:
        return None
    return left - right
