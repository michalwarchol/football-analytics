import pandas as pd

from football_analytics_ml.dataset.validation import (
    odds_usable_before_cutoff,
    pre_match_feature_columns,
    rows_known_before_kickoff,
    rows_with_verified_kickoff,
    team_snapshot_usable_before_cutoff,
    validate_match_frame,
)


def test_valid_frame_keeps_missing_goals_missing() -> None:
    frame = pd.DataFrame(
        [
            {
                "match_id": "m1",
                "kickoff_time": "2018-08-10T19:00:00Z",
                "home_team_id": "a",
                "away_team_id": "b",
                "home_goals": None,
            }
        ]
    )
    report = validate_match_frame(frame)
    assert report.valid
    assert report.errors == []
    assert pd.isna(frame.loc[0, "home_goals"])


def test_invalid_scores_duplicates_and_teams() -> None:
    frame = pd.DataFrame(
        [
            {
                "match_id": "m1",
                "kickoff_time": "not-a-date",
                "home_team_id": "a",
                "away_team_id": "a",
                "home_goals": -1,
            },
            {
                "match_id": "m1",
                "kickoff_time": "2018-08-10T19:00:00Z",
                "home_team_id": "a",
                "away_team_id": "b",
                "home_goals": 1,
            },
        ]
    )
    report = validate_match_frame(frame)
    assert not report.valid
    assert any("duplicate" in error for error in report.errors)
    assert any("same home and away" in error for error in report.errors)
    assert any("kickoff" in error for error in report.errors)
    assert any("home_goals" in error for error in report.errors)


def test_information_at_or_after_kickoff_is_not_pre_match() -> None:
    frame = pd.DataFrame(
        {
            "as_of": ["2018-08-10T18:00:00Z", "2018-08-10T19:00:00Z"],
            "kickoff_time": ["2018-08-10T19:00:00Z", "2018-08-10T19:00:00Z"],
        }
    )
    known = rows_known_before_kickoff(frame, as_of_column="as_of", kickoff_column="kickoff_time")
    assert known.tolist() == [True, False]
    assert pre_match_feature_columns(["elo", "home_goals", "xg"]) == ["home_goals", "xg"]


def test_unverified_kickoff_precision_is_not_a_cutoff_instant() -> None:
    frame = pd.DataFrame(
        {
            "as_of": ["2018-08-10T18:00:00Z", "2018-08-09T18:00:00Z", "2018-08-09T18:00:00Z"],
            "kickoff_time": ["2018-08-10T19:00:00Z", "2018-08-10T00:00:00Z", "2018-08-10T15:00:00Z"],
            "kickoff_precision": ["INSTANT", "DATE_ONLY", "CLOCK_WITHOUT_ZONE"],
        }
    )
    known = rows_known_before_kickoff(
        frame,
        as_of_column="as_of",
        kickoff_column="kickoff_time",
        precision_column="kickoff_precision",
    )
    assert known.tolist() == [True, False, False]
    assert rows_with_verified_kickoff(frame).tolist() == [True, False, False]
    assert rows_with_verified_kickoff(frame.drop(columns=["kickoff_precision"])).tolist() == [False, False, False]


def test_uncertain_history_and_untimed_odds_are_not_pre_match_features() -> None:
    snapshots = pd.DataFrame(
        {
            "as_of": ["2018-08-10T12:00:00Z", "2018-08-10T12:00:00Z", "2018-08-10T12:00:00Z", "2018-08-10T18:00:00Z"],
            "published_at": ["2018-08-10T11:00:00Z", pd.NaT, "2018-08-10T11:00:00Z", "2018-08-10T20:00:00Z"],
            "availability": ["PUBLISHED", "UNKNOWN", "RECONSTRUCTED", "PUBLISHED"],
            "cutoff": ["2018-08-10T15:00:00Z"] * 4,
        }
    )
    usable = team_snapshot_usable_before_cutoff(snapshots, cutoff_column="cutoff")
    assert usable.tolist() == [True, False, False, False]

    odds = pd.DataFrame(
        {
            "captured_at": ["2018-08-10T12:00:00Z", "2018-08-10T12:00:00Z", "2018-08-10T16:00:00Z"],
            "timing_known": [True, False, True],
            "cutoff": ["2018-08-10T15:00:00Z"] * 3,
        }
    )
    assert odds_usable_before_cutoff(odds, cutoff_column="cutoff").tolist() == [True, False, False]
