"""Audit helpers and the synthetic leakage suite."""

from datetime import datetime, timedelta, timezone

import pandas as pd

from football_analytics_ml.audit.checks import Status, exit_code, failed, passed, warning
from football_analytics_ml.audit.classify import classify_exclusion, same_instant_group_kind
from football_analytics_ml.audit.independent import EloResult, EloTarget, elo_ratings
from football_analytics_ml.audit.leakage import audit_leakage
from football_analytics_ml.audit.models import _probability_issues
from football_analytics_ml.dataset.builder import build_training_dataset
from football_analytics_ml.config import DatasetConfig
from synthetic import make_match


def test_cup_replays_with_distinct_fixture_keys_are_not_duplicates() -> None:
    assert same_instant_group_kind(["match-1", "match-2"], ["FINISHED", "FINISHED"]) == "distinct_fixture_keys"
    assert same_instant_group_kind(["", ""], ["FINISHED", "FINISHED"]) == "suspicious_overlap"


def test_unfinished_league_match_is_an_expected_exclusion() -> None:
    classification, explanation = classify_exclusion("not_finished", "CANCELLED")
    assert classification == "Expected"
    assert "CANCELLED" in explanation
    quality, _ = classify_exclusion("invalid_score", "FINISHED")
    assert quality == "Data quality issue"
    unexpected, _ = classify_exclusion("not_a_reason", "FINISHED")
    assert unexpected == "Unexpected"


def test_exit_code_treats_critical_not_checked_as_failure() -> None:
    assert exit_code([passed("ok", "ok"), warning("gap", "optional gap")]) == 0
    assert exit_code([failed("broken", "broken")]) == 1
    from football_analytics_ml.audit.checks import not_checked

    assert exit_code([not_checked("database.read_only", "no database", critical=True)]) == 1
    assert exit_code([not_checked("models.context_predictions_absent", "optional", critical=False)]) == 0


def test_probability_sum_is_rejected() -> None:
    issues: list[dict[str, object]] = []
    _probability_issues(issues, "sample.json", "m1", {"homeWin": 0.5, "draw": 0.5, "awayWin": 0.5})
    assert issues and issues[0]["issue"] == "sum"
    issues.clear()
    _probability_issues(issues, "sample.json", "m1", {"homeWin": 0.5, "draw": 0.3, "awayWin": 0.2})
    assert issues == []


def test_independent_elo_matches_the_logistic_formula() -> None:
    kickoff = datetime(2018, 8, 1, 15, tzinfo=timezone.utc)
    ratings = elo_ratings(
        [
            EloResult("m1", "s1", kickoff + timedelta(hours=3), "Arsenal", "Everton", 1, 0),
        ],
        [EloTarget("m2", "s1", kickoff + timedelta(days=7), "Arsenal", "Chelsea")],
    )
    expected = 1.0 / (1.0 + 10.0 ** (-100.0 / 400.0))
    home = 1500.0 + 20.0 * (1.0 - expected)
    assert ratings["m2"][0] == home
    assert ratings["m2"][1] == 1500.0


def test_independent_features_match_the_builder_on_a_fixture() -> None:
    from football_analytics_ml.audit.features import _compare_league
    from football_analytics_ml.audit.independent import statistic_index
    from synthetic import make_stat

    matches = [
        make_match("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 2, 0),
        make_match("m2", "2018-08-08T15:00:00Z", "Arsenal", "Chelsea", 1, 1),
        make_match("m3", "2018-08-20T15:00:00Z", "Liverpool", "Arsenal", 0, 3),
    ]
    statistics = [make_stat("m1", "Arsenal", shots=10, xg=1.5, xga=0.4), make_stat("m2", "Arsenal", shots=8, xg=1.1, xga=0.8)]
    dataset = build_training_dataset(
        matches,
        statistics,
        [],
        DatasetConfig(cutoff_hours=24, result_availability_delay_hours=3, competition_scope=frozenset({"c1"})),
    )
    sample = dataset.frame.loc[dataset.frame["match_id"] == "m3"].iloc[0]
    discrepancies: list[dict[str, object]] = []
    ratings = elo_ratings(
        [
            EloResult(
                match.match_id,
                match.season_id,
                match.kickoff_time + timedelta(hours=3),
                match.home_team_id,
                match.away_team_id,
                int(match.home_goals or 0),
                int(match.away_goals or 0),
            )
            for match in matches
        ],
        [
            EloTarget(
                "m3",
                sample["season_id"],
                pd.Timestamp(sample["prediction_cutoff"]).to_pydatetime(),
                "Liverpool",
                "Arsenal",
            )
        ],
    )
    _compare_league(
        discrepancies,
        sample,
        matches[2],
        matches,
        statistic_index(statistics, "footystats"),
        ratings,
        frozenset({"c1"}),
        24.0,
        3.0,
    )
    assert discrepancies == []


def test_synthetic_leakage_suite_passes() -> None:
    checks, _payload = audit_leakage(None, None)
    failed_checks = [item.check_id for item in checks if item.status is not Status.PASS and item.check_id != "leakage.delay_sensitivity_stored_datasets"]
    assert failed_checks == []
    assert any(item.check_id == "leakage.delay_sensitivity_stored_datasets" and item.status is Status.NOT_CHECKED for item in checks)
