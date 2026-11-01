import math

import pytest

from football_analytics_ml.features.attack import average_shots, average_xg, home_attack_profile
from football_analytics_ml.features.defense import average_goals_conceded, average_xga
from football_analytics_ml.features.elo import EloEngine, EloMatch, expected_home_score
from football_analytics_ml.features.form import recency_weights, weighted_form
from football_analytics_ml.features.registry import FEATURE_NAMES, FEATURE_SPECS, TARGET_COLUMNS
from football_analytics_ml.features.rolling import rolling_stats
from football_analytics_ml.features.schedule import schedule_block
from football_analytics_ml.data.repository import normalize_database_url
from synthetic import make_view, utc


def test_feature_registry_is_unique_and_separated_from_targets() -> None:
    assert len(FEATURE_NAMES) == len(set(FEATURE_NAMES))
    assert len(FEATURE_SPECS) == len(FEATURE_NAMES)
    assert not set(FEATURE_NAMES) & set(TARGET_COLUMNS)
    assert "home_goals" not in FEATURE_NAMES
    assert 40 <= len(FEATURE_NAMES) <= 80
    for spec in FEATURE_SPECS:
        assert spec.description
        assert spec.dtype in {"float64", "int64"}
        assert spec.missing_value_policy
        assert spec.point_in_time


def test_rolling_windows_and_complete_case_statistics() -> None:
    history = [
        make_view("m1", "2018-08-01T15:00:00Z", is_home=True, scored=2, conceded=0, shots=10, xg=1.5, xga=0.2),
        make_view("m2", "2018-08-08T15:00:00Z", is_home=False, scored=0, conceded=1, shots=4, xg=None, xga=0.8),
        make_view("m3", "2018-08-15T15:00:00Z", is_home=True, scored=3, conceded=3, shots=6, xg=1.0, xga=1.0),
        make_view("m4", "2018-08-22T15:00:00Z", is_home=False, scored=1, conceded=2, shots=8, xg=0.5, xga=1.2),
    ]
    last_3 = rolling_stats(history, 3)
    last_5 = rolling_stats(history, 5)
    last_10 = rolling_stats(history, 10)
    assert last_3.matches == 3
    assert last_5.matches == 4
    assert last_10.matches == 4
    assert last_3.avg_goals_scored == pytest.approx((0 + 3 + 1) / 3)
    assert last_5.win_pct == pytest.approx(1 / 4)
    assert last_5.draw_pct == pytest.approx(1 / 4)
    assert last_5.loss_pct == pytest.approx(2 / 4)
    assert last_5.avg_points == pytest.approx((3 + 0 + 1 + 0) / 4)
    assert last_3.avg_shots == pytest.approx((4 + 6 + 8) / 3)
    assert last_3.shots_sample_count == 3
    assert last_3.avg_xg is None
    assert last_3.xg_sample_count == 2
    assert rolling_stats(history[:1], 5).avg_shots == pytest.approx(10)
    assert rolling_stats(history, 5).avg_xg is None
    assert rolling_stats(history, 5).xg_sample_count == 3
    assert rolling_stats([], 5).avg_goals_scored is None
    assert rolling_stats([], 5).matches == 0
    assert average_goals_conceded(history[:1], 5)[0] == pytest.approx(0)
    assert average_xga(history[:1], 5)[0] == pytest.approx(0.2)
    shots_average, shots_count = average_shots(history[:1], 5)
    assert shots_average == pytest.approx(10)
    assert shots_count == 1
    assert average_xg(history[1:2], 5)[0] is None
    home = home_attack_profile(history)
    assert home.matches == 2
    assert home.avg_goals_scored == pytest.approx(2.5)


def test_form_weights_recent_matches_more_heavily_and_stays_null_without_history() -> None:
    history = [
        make_view("m1", "2018-08-01T15:00:00Z", is_home=True, scored=1, conceded=0),
        make_view("m2", "2018-08-08T15:00:00Z", is_home=False, scored=0, conceded=0),
    ]
    assert weighted_form([], 5) is None
    assert recency_weights(2, "linear_recency") == [1.0, 2.0]
    assert weighted_form(history, 5) == pytest.approx((1 * 3 + 2 * 1) / 3)
    assert weighted_form(history, 5, strategy="uniform") == pytest.approx(2.0)
    with pytest.raises(ValueError):
        weighted_form(history, 5, strategy="opponent_adjusted")


def test_schedule_distinguishes_missing_history_from_zero_matches() -> None:
    kickoff = utc("2018-08-20T15:00:00Z")
    empty = schedule_block([], kickoff)
    assert empty.days_since_previous_match is None
    assert empty.matches_last_7_days is None
    history = [make_view("m1", "2018-08-10T15:00:00Z", is_home=True, scored=1, conceded=0)]
    block = schedule_block(history, kickoff)
    assert block.days_since_previous_match == pytest.approx(10.0)
    assert block.matches_last_7_days == 0
    assert block.matches_last_14_days == 1
    assert block.matches_last_30_days == 1


def test_elo_update_home_advantage_regression_and_new_team() -> None:
    expected = 1 / (1 + 10 ** (-100 / 400))
    assert expected_home_score(1500, 1500, 100) == pytest.approx(expected)
    engine = EloEngine(initial_rating=1500, k_factor=20, home_advantage=100, offseason_regression=0)
    results = [
        EloMatch("m1", "s1", utc("2018-08-01T18:00:00Z"), "A", "B", 1, 0),
        EloMatch("m2", "s2", utc("2019-08-01T18:00:00Z"), "A", "C", 0, 0),
    ]
    history = engine.rating_history(results)
    home_row = next(row for row in history if row.match_id == "m1" and row.team_id == "A")
    assert home_row.pre_match_rating == pytest.approx(1500)
    assert home_row.post_match_rating == pytest.approx(1500 + 20 * (1 - expected))
    carried = EloEngine(offseason_regression=0).rating_history(results)
    season_two = next(row for row in carried if row.match_id == "m2" and row.team_id == "A")
    assert season_two.pre_match_rating == pytest.approx(home_row.post_match_rating)
    reset = EloEngine(offseason_regression=1).rating_history(results)
    reset_row = next(row for row in reset if row.match_id == "m2" and row.team_id == "A")
    assert reset_row.pre_match_rating == pytest.approx(1500)
    assert math.isfinite(reset_row.post_match_rating)


def test_database_url_drops_the_prisma_schema_parameter() -> None:
    normalized = normalize_database_url(
        "postgresql://football:football@127.0.0.1:5433/football_analytics?schema=public"
    )
    assert normalized == "postgresql+psycopg://football:football@127.0.0.1:5433/football_analytics"
