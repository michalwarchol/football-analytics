"""Temporal and semantic checks for cross-competition context."""

from datetime import timedelta

import pandas as pd

from football_analytics_ml.dataset.variants import CrossCompetitionConfig, build_dataset_variants
from football_analytics_ml.evaluation.ablation import ABLATION_GROUPS, run_ablation
from football_analytics_ml.features.elo import EloEngine, EloMatch, EloTarget
from football_analytics_ml.models.context_logistic import ContextLogisticModel
from football_analytics_ml.models.context_poisson import ContextPoissonModel
from synthetic import make_match, utc
from test_statistical_models import league_frame


def _league(match_id: str, kickoff: str, home: str, away: str, home_goals: int, away_goals: int, season: str = "2018/2019"):
    match = make_match(
        match_id,
        kickoff,
        home,
        away,
        home_goals,
        away_goals,
        season_name=season,
        competition_id="premier-league",
        competition_name="Premier League",
    )
    return _with_context(match, "DOMESTIC_LEAGUE", "REGULATION")


def _cup(match_id: str, kickoff: str, home: str, away: str, home_goals: int | None, away_goals: int | None, **kwargs):
    match = make_match(
        match_id,
        kickoff,
        home,
        away,
        home_goals,
        away_goals,
        competition_id="ucl",
        competition_name="Champions League",
        status=kwargs.pop("status", "FINISHED"),
    )
    return _with_context(match, kwargs.pop("category", "EUROPEAN_CUP"), kwargs.pop("semantics", "REGULATION"), **kwargs)


def _with_context(match, category: str, semantics: str | None, **kwargs):
    return type(match)(
        **{
            **match.__dict__,
            "competition_category": category,
            "score_semantics": semantics,
            "neutral_venue": kwargs.get("neutral_venue"),
            "no_home_away": kwargs.get("no_home_away"),
            "extra_time_minutes": kwargs.get("extra_time_minutes"),
        }
    )


def _variants(matches):
    return build_dataset_variants(
        matches,
        config=CrossCompetitionConfig(target_competition_ids=frozenset({"premier-league"})),
        generated_at=utc("2026-01-01T00:00:00Z"),
    )


def test_schedule_uses_cup_while_league_feature_does_not():
    matches = [
        _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0),
        _cup("c1", "2018-08-08T15:00:00Z", "Arsenal", "Porto", 2, 0),
        _league("l2", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 1, 1),
    ]
    variants = _variants(matches)
    row = variants.league_schedule.loc[variants.league_schedule["match_id"] == "l2"].iloc[0]
    assert row["home_days_since_previous_match"] == 11
    assert row["home_rest_days_all_comp"] == 4
    assert row["home_european_matches_last_14"] == 1
    assert row["home_avg_goals_scored_last_5"] == 1
    full = variants.full_context.loc[variants.full_context["match_id"] == "l2"].iloc[0]
    assert full["home_goals_last_5_all_comp"] == 1.5


def test_future_and_recent_cups_do_not_leak():
    matches = [
        _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0),
        _cup("too-recent", "2018-08-11T20:00:00Z", "Arsenal", "Porto", 4, 0),
        _cup("same-kickoff", "2018-08-12T15:00:00Z", "Arsenal", "Benfica", 3, 0),
        _cup("future", "2018-08-20T19:00:00Z", "Arsenal", "Ajax", 5, 0),
        _league("target", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 0, 0),
    ]
    variants = _variants(matches)
    row = variants.full_context.loc[variants.full_context["match_id"] == "target"].iloc[0]
    assert row["home_rest_days_all_comp"] == 11
    assert row["home_goals_last_5_all_comp"] == 1
    assert row["home_european_matches_last_14"] == 0


def test_unknown_and_extra_time_scores_stay_out_of_goal_features():
    matches = [
        _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0),
        _cup("unknown", "2018-08-05T15:00:00Z", "Arsenal", "Porto", 9, 0, semantics="UNKNOWN"),
        _cup("extra", "2018-08-08T15:00:00Z", "Arsenal", "Benfica", 1, 1, semantics="AFTER_EXTRA_TIME", extra_time_minutes=30),
        _league("target", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 2, 1),
    ]
    variants = _variants(matches)
    row = variants.full_context.loc[variants.full_context["match_id"] == "target"].iloc[0]
    assert row["home_matches_last_14_all_comp"] == 3
    assert row["home_goals_last_5_all_comp"] == 1
    assert pd.isna(row["home_xg_last_5_all_comp"])
    assert row["home_xg_sample_count_last_5_all_comp"] == 0


def test_neutral_venue_does_not_add_home_advantage():
    kickoff = utc("2018-08-01T15:00:00Z")
    neutral = EloMatch("n", "s", kickoff + timedelta(hours=3), "Arsenal", "Porto", 1, 0, home_advantage=0.0)
    home = EloMatch("h", "s", kickoff + timedelta(hours=3), "Arsenal", "Porto", 1, 0, home_advantage=100.0)
    engine = EloEngine(initial_rating=1500, k_factor=20, home_advantage=100)
    target = [EloTarget("later", "s", kickoff + timedelta(days=7), "Arsenal", "Porto")]
    neutral_rating = engine.ratings_as_of([neutral], target)["later"].home_elo
    home_rating = engine.ratings_as_of([home], target)["later"].home_elo
    assert neutral_rating > home_rating


def test_variants_are_aligned_and_deterministic():
    matches = [
        _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0),
        _cup("c1", "2018-08-08T15:00:00Z", "Arsenal", "Porto", 2, 0),
        _league("l2", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 1, 1),
        _league("l3", "2018-08-19T15:00:00Z", "Everton", "Arsenal", 0, 2),
    ]
    first = _variants(matches)
    second = _variants(list(reversed(matches)))
    assert first.aligned
    assert list(first.league_only["match_id"]) == list(first.full_context["match_id"])
    assert list(first.league_only["prediction_cutoff"].astype(str)) == list(first.full_context["prediction_cutoff"].astype(str))
    assert first.metadata["fingerprint"] == second.metadata["fingerprint"]
    assert first.metadata["feature_set"] == "cross_competition_v1"
    assert int(first.metadata["context_cup_matches"]) == 1


def test_context_models_emit_distributions_and_do_not_impute():
    frame = league_frame(matches_per_team_pair=1, seasons=2)
    frame["rest_days_difference_all_comp"] = frame["elo_difference"] / 100.0
    frame["home_matches_last_7_all_comp"] = 1
    frame["away_matches_last_7_all_comp"] = 0
    logistic = ContextLogisticModel(["elo_difference", "rest_days_difference_all_comp"])
    logistic.fit(frame)
    prediction = logistic.predict(frame.head(1))[0]
    total = prediction.probabilities.home_win + prediction.probabilities.draw + prediction.probabilities.away_win
    assert abs(total - 1.0) < 1e-8
    poisson = ContextPoissonModel(["rest_days_difference_all_comp"])
    poisson.fit(frame)
    score = poisson.predict(frame.head(1))[0]
    score_total = score.probabilities.home_win + score.probabilities.draw + score.probabilities.away_win
    assert abs(score_total - 1.0) < 1e-8
    missing = frame.head(1).copy()
    missing["rest_days_difference_all_comp"] = None
    try:
        poisson.predict(missing)
    except Exception as error:
        assert error.__class__.__name__ == "MissingFeatureError"
    else:
        raise AssertionError("missing rest days were accepted")


def test_ablation_compares_the_same_protocol():
    frame = league_frame(matches_per_team_pair=1, seasons=3)
    for name, features in ABLATION_GROUPS.items():
        del name
        for feature in features:
            if feature not in frame.columns:
                frame[feature] = 0.1 if "difference" in feature or feature.endswith("elo_difference") else 1.0
    frame["elo_difference_all_comp"] = frame["elo_difference"]
    report = run_ablation(frame, min_train_seasons=2, groups=ABLATION_GROUPS)
    assert [row["group"] for row in report["groups"]] == list(ABLATION_GROUPS)
    assert report["test_rows_used_for_tuning"] is False
    assert all(row["matches"] > 0 for row in report["groups"])
