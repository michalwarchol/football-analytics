import pandas as pd
import pytest

from football_analytics_ml.features.registry import FEATURE_NAMES
from football_analytics_ml.features.snapshots import published_numeric, snapshot_usable
from football_analytics_ml.dataset.validation import team_snapshot_usable_before_cutoff
from synthetic import build, make_match, make_snapshot, make_stat, utc


def _features(dataset, match_id: str) -> pd.Series:
    row = dataset.frame.loc[dataset.frame["match_id"] == match_id]
    assert len(row) == 1
    return row.iloc[0][list(FEATURE_NAMES)]


def _assert_passed(dataset) -> None:
    failed = [check.name for check in dataset.checks if not check.passed]
    assert dataset.passed, failed


def test_current_match_result_does_not_change_its_features() -> None:
    base = [
        make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 1, 0),
        make_match("m2", "2018-08-11T15:00:00Z", "A", "C", 0, 0),
    ]
    changed = [
        base[0],
        make_match("m2", "2018-08-11T15:00:00Z", "A", "C", 4, 1),
    ]
    first = build(base)
    second = build(changed)
    _assert_passed(first)
    pd.testing.assert_series_equal(_features(first, "m2"), _features(second, "m2"))
    assert first.frame.loc[first.frame["match_id"] == "m2", "match_result"].item() == "D"
    assert second.frame.loc[second.frame["match_id"] == "m2", "match_result"].item() == "H"
    assert int(second.frame.loc[second.frame["match_id"] == "m2", "home_goals"].item()) == 4


def test_future_match_does_not_change_earlier_features() -> None:
    early = make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 1, 0)
    first = build([early, make_match("m2", "2018-08-20T15:00:00Z", "A", "C", 0, 0)])
    second = build([early, make_match("m2", "2018-08-20T15:00:00Z", "A", "C", 6, 0)])
    pd.testing.assert_series_equal(_features(first, "m1"), _features(second, "m1"))


def test_rolling_average_uses_only_eligible_past_matches() -> None:
    matches = [
        make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 2, 0),
        make_match("m2", "2018-08-08T15:00:00Z", "A", "C", 1, 1),
        make_match("m3", "2018-08-15T15:00:00Z", "D", "A", 0, 3),
        make_match("m4", "2018-08-22T15:00:00Z", "A", "B", 9, 9),
    ]
    dataset = build(matches)
    _assert_passed(dataset)
    row = _features(dataset, "m4")
    assert row["home_sample_count_last_5"] == 3
    assert row["home_avg_goals_scored_last_5"] == pytest.approx(2.0)
    assert row["home_avg_goals_conceded_last_5"] == pytest.approx(1 / 3)
    assert row["home_sample_count_last_3"] == 3
    assert row["home_avg_goals_scored_last_3"] == pytest.approx(2.0)
    assert row["home_team_home_avg_goals_scored"] == pytest.approx(1.5)
    assert row["home_home_sample_count"] == 2
    assert row["home_team_home_win_pct"] == pytest.approx(0.5)
    earlier = _features(dataset, "m2")
    assert earlier["home_sample_count_last_5"] == 1
    assert earlier["home_avg_goals_scored_last_5"] == pytest.approx(2.0)


def test_elo_is_calculated_before_the_target_match() -> None:
    matches = [
        make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 2, 0),
        make_match("m2", "2018-08-08T15:00:00Z", "A", "C", 0, 1),
    ]
    dataset = build(matches)
    opening = _features(dataset, "m1")
    assert opening["home_elo"] == pytest.approx(1500.0)
    assert opening["away_elo"] == pytest.approx(1500.0)
    later = _features(dataset, "m2")
    assert later["home_elo"] > 1500.0
    rerun = build([matches[0], make_match("m2", "2018-08-08T15:00:00Z", "A", "C", 4, 0)])
    assert later["home_elo"] == pytest.approx(float(_features(rerun, "m2")["home_elo"]))


def test_same_kickoff_matches_do_not_influence_each_other() -> None:
    same_time = "2018-08-11T15:00:00Z"
    matches = [
        make_match("m1", same_time, "A", "B", 3, 0),
        make_match("m2", same_time, "C", "D", 0, 2),
        make_match("m3", "2018-08-18T15:00:00Z", "A", "C", 1, 1),
    ]
    dataset = build(matches)
    assert _features(dataset, "m1")["home_elo"] == pytest.approx(1500.0)
    assert _features(dataset, "m2")["away_elo"] == pytest.approx(1500.0)
    assert _features(dataset, "m1")["elo_difference"] == pytest.approx(0.0)
    assert _features(dataset, "m2")["elo_difference"] == pytest.approx(0.0)
    later = _features(dataset, "m3")
    assert later["home_elo"] > 1500.0
    assert later["away_elo"] < 1500.0


def test_rescheduled_match_uses_the_stored_kickoff() -> None:
    target = make_match("target", "2018-08-10T15:00:00Z", "A", "D", 1, 0)
    before = build([make_match("moved", "2018-08-01T15:00:00Z", "A", "B", 5, 0), target])
    after = build([make_match("moved", "2018-08-20T15:00:00Z", "A", "B", 5, 0), target])
    assert _features(before, "target")["home_avg_goals_scored_last_5"] == pytest.approx(5.0)
    assert pd.isna(_features(after, "target")["home_avg_goals_scored_last_5"])
    assert _features(after, "moved")["home_avg_goals_scored_last_5"] == pytest.approx(1.0)


def test_unverified_kickoff_is_excluded_from_labels_and_history() -> None:
    dataset = build(
        [
            make_match("dated", "2018-08-01T00:00:00Z", "A", "B", 4, 0, precision="DATE_ONLY"),
            make_match("clock", "2018-08-02T15:00:00Z", "A", "C", 4, 0, precision="CLOCK_WITHOUT_ZONE"),
            make_match("instant", "2018-08-10T15:00:00Z", "A", "D", 1, 0),
        ]
    )
    assert dataset.frame["match_id"].tolist() == ["instant"]
    assert pd.isna(_features(dataset, "instant")["home_avg_goals_scored_last_5"])
    assert dataset.quality["exclusion_reasons"]["unverified_kickoff"] == 2


def test_snapshot_published_after_cutoff_is_excluded() -> None:
    kickoff = "2018-08-10T15:00:00Z"
    dataset = build(
        [make_match("m1", kickoff, "A", "B", 1, 0)],
        snapshots=[
            make_snapshot("late", "A", "2018-08-10T16:00:00Z", published_at="2018-08-10T16:00:00Z", availability="PUBLISHED", ppg=2.4),
            make_snapshot("early", "B", "2018-08-09T12:00:00Z", published_at="2018-08-09T12:00:00Z", availability="PUBLISHED", ppg=1.1),
        ],
    )
    row = _features(dataset, "m1")
    assert pd.isna(row["home_published_overall_ppg"])
    assert row["away_published_overall_ppg"] == pytest.approx(1.1)


def test_unknown_publication_is_not_treated_as_available() -> None:
    snapshots = [
        make_snapshot("unknown", "A", "2018-08-01T00:00:00Z", published_at=None, availability="UNKNOWN", ppg=2.2),
        make_snapshot("reconstructed", "A", "2018-08-01T00:00:00Z", published_at="2018-08-01T00:00:00Z", availability="RECONSTRUCTED", ppg=2.8),
        make_snapshot("unpublished", "A", "2018-08-01T00:00:00Z", published_at=None, availability="PUBLISHED", ppg=1.7),
    ]
    cutoff = utc("2018-08-10T15:00:00Z")
    assert published_numeric(snapshots, "A", cutoff, "preMatchOverallPpg") is None
    frame = pd.DataFrame(
        {
            "as_of": ["2018-08-01T00:00:00Z"],
            "published_at": [pd.NaT],
            "availability": ["UNKNOWN"],
            "cutoff": ["2018-08-10T15:00:00Z"],
        }
    )
    assert team_snapshot_usable_before_cutoff(frame, cutoff_column="cutoff").tolist() == [False]
    assert snapshot_usable(snapshots[0], cutoff) is False
    dataset = build([make_match("m1", "2018-08-10T15:00:00Z", "A", "B", 1, 0)], snapshots=snapshots)
    assert pd.isna(_features(dataset, "m1")["home_published_overall_ppg"])


def test_missing_xg_stays_missing_and_providers_are_not_mixed() -> None:
    matches = [
        make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 1, 0),
        make_match("m2", "2018-08-10T15:00:00Z", "A", "C", 1, 0),
    ]
    statistics = [
        make_stat("m1", "A", shots=10, xg=None, provider="footystats"),
        make_stat("m1", "A", shots=99, xg=2.5, provider="statsbomb"),
    ]
    dataset = build(matches, statistics)
    row = _features(dataset, "m2")
    assert pd.isna(row["home_avg_xg_last_5"])
    assert row["home_xg_sample_count_last_5"] == 0
    assert row["home_avg_shots_last_5"] == pytest.approx(10.0)
    assert float(row["home_avg_xg_last_5"]) != 0 if False else pd.isna(row["home_avg_xg_last_5"])
    partial = build(
        matches,
        [make_stat("m1", "A", shots=None, xg=None)],
    )
    partial_row = _features(partial, "m2")
    assert pd.isna(partial_row["home_avg_shots_last_5"])
    assert partial_row["home_shots_sample_count_last_5"] == 0
    assert partial_row["home_avg_goals_scored_last_5"] == pytest.approx(1.0)


def test_dataset_generation_is_deterministic() -> None:
    matches = [
        make_match("m2", "2018-08-12T15:00:00Z", "C", "A", 0, 2),
        make_match("m1", "2018-08-01T12:00:00Z", "A", "B", 1, 1),
    ]
    statistics = [make_stat("m1", "A", shots=8, shots_on_target=3, corners=4, xg=1.25, xga=0.4)]
    first = build(matches, statistics)
    second = build(list(reversed(matches)), statistics)
    pd.testing.assert_frame_equal(first.frame, second.frame)
    assert first.metadata["source_fingerprint"] == second.metadata["source_fingerprint"]
    assert first.frame["match_id"].tolist() == ["m1", "m2"]


def test_duplicate_matches_do_not_create_training_rows() -> None:
    duplicate = make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 1, 0)
    other = make_match("m2", "2018-08-10T15:00:00Z", "C", "D", 2, 2)
    dataset = build([duplicate, duplicate, other])
    assert dataset.frame["match_id"].tolist() == ["m2"]
    assert dataset.quality["duplicate_match_ids"] == ["m1"]
    assert dataset.quality["exclusion_reasons"]["duplicate_match_id"] == 2
    assert pd.isna(_features(dataset, "m2")["home_avg_goals_scored_last_5"])


def test_first_match_does_not_receive_fabricated_history() -> None:
    dataset = build([make_match("m1", "2018-08-01T15:00:00Z", "A", "B", 3, 1)])
    _assert_passed(dataset)
    row = _features(dataset, "m1")
    assert row["home_sample_count_last_5"] == 0
    assert row["away_sample_count_last_5"] == 0
    assert pd.isna(row["home_form_last_5"])
    assert pd.isna(row["home_avg_goals_scored_last_5"])
    assert pd.isna(row["home_win_pct_last_5"])
    assert pd.isna(row["home_days_since_previous_match"])
    assert pd.isna(row["home_matches_last_7_days"])
    assert row["home_elo"] == pytest.approx(1500.0)
    assert row["home_avg_goals_scored_last_5"] != 0


def test_non_final_match_is_not_used_as_a_completed_result() -> None:
    dataset = build(
        [
            make_match("live", "2018-08-05T15:00:00Z", "A", "B", 4, 0, status="LIVE"),
            make_match("postponed", "2018-08-06T15:00:00Z", "A", "C", 4, 0, status="POSTPONED"),
            make_match("finished", "2018-08-12T15:00:00Z", "A", "D", 1, 0),
        ]
    )
    assert dataset.frame["match_id"].tolist() == ["finished"]
    assert pd.isna(_features(dataset, "finished")["home_avg_goals_scored_last_5"])
    assert dataset.quality["exclusion_reasons"]["not_finished"] == 2


def test_other_competitions_are_included_only_inside_the_explicit_scope() -> None:
    cup = make_match(
        "cup",
        "2018-08-01T15:00:00Z",
        "A",
        "Z",
        7,
        0,
        competition_id="c2",
        competition_name="FA Cup",
        season_id="cup-s",
        season_name="2018/2019",
    )
    league = make_match("league", "2018-08-10T15:00:00Z", "A", "B", 1, 0)
    scoped = build([cup, league])
    assert scoped.frame["match_id"].tolist() == ["league"]
    assert pd.isna(_features(scoped, "league")["home_avg_goals_scored_last_5"])
    assert scoped.quality["exclusion_reasons"]["outside_competition_scope"] == 1

    included = build([cup, league], competition_scope=frozenset({"c1", "c2"}))
    assert _features(included, "league")["home_avg_goals_scored_last_5"] == pytest.approx(7.0)
    assert set(included.frame["match_id"]) == {"cup", "league"}


def test_default_cutoff_excludes_matches_that_are_not_yet_knowable() -> None:
    dataset = build(
        [
            make_match("old", "2018-08-01T15:00:00Z", "A", "B", 2, 0),
            make_match("recent", "2018-08-10T05:00:00Z", "A", "C", 6, 0),
            make_match("target", "2018-08-10T15:00:00Z", "A", "D", 1, 0),
        ],
        cutoff_hours=24,
        result_availability_delay_hours=3,
    )
    row = _features(dataset, "target")
    assert row["home_avg_goals_scored_last_5"] == pytest.approx(2.0)
    assert row["home_sample_count_last_5"] == 1
    assert row["home_matches_last_7_days"] == 0
    assert row["home_matches_last_14_days"] == 1
