"""Synthetic leagues and checks for the statistical models."""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import pytest
from scipy.optimize import check_grad

from football_analytics_ml.models.base import InvalidPredictionError, MissingFeatureError
from football_analytics_ml.models.dixon_coles import DixonColesModel, _dixon_coles_gradient, _dixon_coles_objective
from football_analytics_ml.models.elo_baseline import EloBaseline, replay_elo_difference
from football_analytics_ml.models.historical_baseline import HistoricalBaseline
from football_analytics_ml.models.poisson import PoissonModel, _poisson_gradient, _poisson_objective
from football_analytics_ml.models.score_distribution import dixon_coles_tau, probability_at, score_distribution
from football_analytics_ml.models.serialization import load_model, save_model
from football_analytics_ml.models.poisson import _Design


def _kickoff(season: int, match_index: int) -> datetime:
    return datetime(2016 + season, 8, 1, tzinfo=timezone.utc) + timedelta(days=7 * match_index)


def league_frame(matches_per_team_pair: int = 4, seasons: int = 4, seed: int = 3) -> pd.DataFrame:
    """A small league with every result label and separated seasons."""
    teams = ["A", "B", "C", "D"]
    rng = np.random.default_rng(seed)
    rows = []
    match_id = 0
    for season in range(seasons):
        for home in teams:
            for away in teams:
                if home == away:
                    continue
                for repeat in range(matches_per_team_pair):
                    kickoff = _kickoff(season, match_id % 20) + timedelta(days=repeat)
                    home_goals = int(rng.poisson(1.6 if home == "A" else 1.1))
                    away_goals = int(rng.poisson(0.7 if away == "D" else 1.0))
                    result = "H" if home_goals > away_goals else "A" if home_goals < away_goals else "D"
                    rows.append(
                        {
                            "match_id": f"m{match_id}",
                            "competition_id": "league",
                            "competition_name": "Example League",
                            "season_id": f"s{season}",
                            "season_name": f"{2016 + season}/{2017 + season}",
                            "home_team_id": home,
                            "away_team_id": away,
                            "kickoff_time": kickoff,
                            "prediction_cutoff": kickoff - timedelta(hours=24),
                            "home_goals": home_goals,
                            "away_goals": away_goals,
                            "match_result": result,
                            "elo_difference": float((home_goals - away_goals) * 20 + rng.normal(0, 5)),
                        }
                    )
                    match_id += 1
    frame = pd.DataFrame(rows).sort_values(["kickoff_time", "match_id"]).reset_index(drop=True)
    frame["elo_difference"] = frame.apply(
        lambda row: 180.0 if row["home_team_id"] == "A" else -160.0 if row["away_team_id"] == "A" else 10.0,
        axis=1,
    )
    for _, group in frame.groupby("season_name"):
        indexes = list(group.index)
        present = set(group["match_result"].astype(str))
        cursor = 0
        for label, home_goals, away_goals in (("H", 2, 0), ("D", 1, 1), ("A", 0, 2)):
            if label not in present and cursor < len(indexes):
                frame.loc[indexes[cursor], ["home_goals", "away_goals", "match_result"]] = [home_goals, away_goals, label]
                present.add(label)
                cursor += 1
    return frame


def _assert_distribution(prediction) -> None:
    probabilities = prediction.probabilities
    total = probabilities.home_win + probabilities.draw + probabilities.away_win
    assert abs(total - 1.0) < 1e-8
    for value in probabilities.as_array():
        assert 0.0 <= value <= 1.0
        assert np.isfinite(value)
    if prediction.markets is not None:
        assert abs(prediction.markets.over_2_5 + prediction.markets.under_2_5 - 1.0) < 1e-8
        assert abs(prediction.markets.btts_yes + prediction.markets.btts_no - 1.0) < 1e-8
    if prediction.score_distribution is not None:
        matrix = np.asarray(prediction.score_distribution.matrix)
        assert np.all(matrix >= 0)
        assert abs(matrix.sum() - 1.0) < 1e-8
        assert prediction.score_distribution.tail_probability < 1e-6


def test_score_probabilities_and_dixon_coles_correction() -> None:
    distribution, probabilities, expected, markets = score_distribution(1.5, 1.1, rho=0.0, max_goals=10)
    assert abs(probabilities.home_win + probabilities.draw + probabilities.away_win - 1) < 1e-8
    assert abs(markets.over_2_5 + markets.under_2_5 - 1) < 1e-8
    assert distribution.tail_probability < 1e-8
    assert abs(expected.home - 1.5) < 1e-3
    assert dixon_coles_tau(0, 0, 1.5, 1.1, -0.1) == pytest.approx(1 - 1.5 * 1.1 * -0.1)
    assert dixon_coles_tau(1, 1, 1.5, 1.1, -0.1) == pytest.approx(1.1)
    corrected, _, _, _ = score_distribution(1.4, 1.1, rho=-0.1, max_goals=12)
    base, _, _, _ = score_distribution(1.4, 1.1, rho=0.0, max_goals=12)
    assert corrected.matrix[0][0] > base.matrix[0][0]
    with pytest.raises(InvalidPredictionError):
        score_distribution(2.5, 2.5, rho=0.5, max_goals=8)


def test_exact_score_mass_is_normalized() -> None:
    total = 0.0
    mass = None
    for home in range(0, 15):
        for away in range(0, 15):
            if mass is None:
                from football_analytics_ml.models.score_distribution import distribution_total_mass

                mass = distribution_total_mass(1.3, 1.05, -0.08)
            total += probability_at(home, away, 1.3, 1.05, rho=-0.08, total_mass=mass)
    assert total == pytest.approx(1.0, abs=1e-6)


def test_models_return_valid_probabilities_and_repeat() -> None:
    frame = league_frame()
    train = frame.iloc[:-30].reset_index(drop=True)
    future = frame.iloc[-30:].reset_index(drop=True)
    poisson = PoissonModel(regularization=0.2)
    poisson.fit(train)
    again = PoissonModel(regularization=0.2)
    again.fit(train)
    first = poisson.predict(future)
    second = again.predict(future)
    assert first[0].probabilities == second[0].probabilities
    dixon = DixonColesModel(regularization=0.2)
    dixon.fit(train)
    historical = HistoricalBaseline(smoothing_alpha=1.0)
    historical.fit(train)
    elo = EloBaseline(regularization_c=1.0, random_seed=7, elo_k_factor=20, elo_home_advantage=100, dataset_elo_k_factor=20, dataset_elo_home_advantage=100)
    elo.fit(train)
    for prediction in [*first, *dixon.predict(future), *historical.predict(future), *elo.predict(future)]:
        _assert_distribution(prediction)


def test_future_results_do_not_change_earlier_fit() -> None:
    frame = league_frame()
    train = frame.iloc[:40].copy()
    altered = frame.copy()
    altered.loc[altered.index[-1], "home_goals"] = 8
    altered.loc[altered.index[-1], "away_goals"] = 0
    altered.loc[altered.index[-1], "match_result"] = "H"
    target = frame.iloc[40:41]
    model = PoissonModel(regularization=0.3)
    model.fit(train)
    other = PoissonModel(regularization=0.3)
    other.fit(train)
    changed = other.predict(target)[0]
    original = model.predict(target)[0]
    assert original.probabilities == changed.probabilities
    leaked = PoissonModel(regularization=0.3)
    leaked.fit(altered.iloc[:40])
    assert leaked.predict(target)[0].probabilities == original.probabilities


def test_prediction_ignores_the_target_score_and_missing_elo_is_not_filled() -> None:
    frame = league_frame()
    model = PoissonModel(regularization=0.3)
    model.fit(frame.iloc[:50])
    target = frame.iloc[50:52].copy()
    before = model.predict(target)[0].probabilities
    target.loc[target.index[0], "home_goals"] = 7
    target.loc[target.index[0], "match_result"] = "H"
    after = model.predict(target)[0].probabilities
    assert before == after
    elo = EloBaseline(dataset_elo_k_factor=20, dataset_elo_home_advantage=100, elo_k_factor=20, elo_home_advantage=100)
    broken = frame.iloc[:80].copy()
    broken.loc[broken.index[0], "elo_difference"] = np.nan
    with pytest.raises(MissingFeatureError):
        elo.fit(broken)


def test_promoted_team_and_short_history_stay_finite() -> None:
    frame = league_frame()
    model = PoissonModel(regularization=1.0)
    model.fit(frame)
    promoted = frame.iloc[:1].copy()
    promoted["away_team_id"] = "NEW"
    prediction = model.predict(promoted)[0]
    _assert_distribution(prediction)
    home_rate, away_rate = model.rates("A", "NEW")
    _, average_away = model.rates("A", "AVERAGE_MISSING")
    assert away_rate == pytest.approx(average_away)
    assert np.isfinite(home_rate)
    short = frame.iloc[:2].copy()
    short.loc[short.index[0], ["home_goals", "away_goals", "match_result"]] = [6, 0, "H"]
    shrunk = PoissonModel(regularization=2.0)
    shrunk.fit(pd.concat([frame.iloc[:30], short], ignore_index=True))
    attack = dict(zip(shrunk.parameters()["teams"], shrunk.parameters()["attack"], strict=True))
    assert abs(attack[str(short.iloc[0]["home_team_id"])]) < 3


def test_serialization_preserves_predictions(tmp_path) -> None:
    frame = league_frame()
    model = DixonColesModel(regularization=0.4)
    model.fit(frame.iloc[:60])
    path = tmp_path / "model.json"
    save_model(model, {"dataset_fingerprint": "test"}, path)
    loaded = load_model(path)
    original = model.predict(frame.iloc[60:63])
    restored = loaded.predict(frame.iloc[60:63])
    assert original[0].probabilities.as_array() == pytest.approx(restored[0].probabilities.as_array())
    text = path.read_text(encoding="utf-8")
    assert "pickle" not in text


def test_poisson_and_dixon_coles_gradients_match() -> None:
    frame = league_frame(matches_per_team_pair=1, seasons=2)
    design = _Design.from_frame(frame, 0.0)
    theta = np.zeros(2 * design.n_teams + 2)
    theta[-2] = 0.2
    theta[-1] = 0.1

    def objective(value: np.ndarray) -> float:
        return _poisson_objective(value, design, 0.1)

    assert check_grad(objective, lambda value: _poisson_gradient(value, design, 0.1), theta, epsilon=1e-6) < 1e-4
    dc_theta = np.append(theta, -0.04)

    def dc_objective(value: np.ndarray) -> float:
        return _dixon_coles_objective(value, design, 0.1)

    assert check_grad(dc_objective, lambda value: _dixon_coles_gradient(value, design, 0.1), dc_theta, epsilon=1e-6) < 1e-4


def test_elo_replay_ignores_later_results() -> None:
    frame = league_frame(matches_per_team_pair=1, seasons=2)
    original = replay_elo_difference(
        frame,
        targets=frame,
        k_factor=20,
        home_advantage=80,
        initial_rating=1500,
        offseason_regression=0,
        result_availability_delay_hours=3,
    )
    altered = frame.copy()
    altered.loc[altered.index[-1], "home_goals"] = 9
    altered.loc[altered.index[-1], "away_goals"] = 0
    changed = replay_elo_difference(
        altered,
        targets=frame.iloc[:1],
        k_factor=20,
        home_advantage=80,
        initial_rating=1500,
        offseason_regression=0,
        result_availability_delay_hours=3,
    )
    assert changed[frame.iloc[0]["match_id"]] == pytest.approx(original[frame.iloc[0]["match_id"]])


def test_optimizer_failure_is_explicit(monkeypatch) -> None:
    frame = league_frame(matches_per_team_pair=1, seasons=1)

    def fail(*args, **kwargs):
        class Result:
            success = False
            message = "forced failure"
            nit = 1
            fun = 1.0
            x = kwargs.get("x0")

        return Result()

    monkeypatch.setattr("football_analytics_ml.models.poisson.minimize", fail)
    with pytest.raises(Exception, match="Poisson optimization failed"):
        PoissonModel().fit(frame)


def test_same_kickoff_does_not_supply_its_result() -> None:
    frame = league_frame(matches_per_team_pair=1, seasons=1)
    same_time = frame.iloc[:2].copy()
    same_time["kickoff_time"] = frame.iloc[0]["kickoff_time"]
    same_time["prediction_cutoff"] = same_time["kickoff_time"] - pd.Timedelta(hours=24)
    ratings = replay_elo_difference(
        same_time,
        targets=same_time,
        k_factor=20,
        home_advantage=100,
        initial_rating=1500,
        offseason_regression=0,
        result_availability_delay_hours=3,
    )
    assert ratings[same_time.iloc[0]["match_id"]] == pytest.approx(0.0)
    assert ratings[same_time.iloc[1]["match_id"]] == pytest.approx(0.0)
