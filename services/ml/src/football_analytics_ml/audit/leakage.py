"""Synthetic leakage cases and the availability-delay sensitivity comparison.

The three-hour delay is an assumption. Passing a test under that assumption
does not prove a provider publication time.
"""

from __future__ import annotations

from typing import Any

import pandas as pd

from football_analytics_ml.audit.checks import Check, failed, not_checked, passed, warning
from football_analytics_ml.config import DatasetConfig
from football_analytics_ml.data.schemas import MatchRecord, TeamSnapshotRecord
from football_analytics_ml.dataset.builder import build_training_dataset
from football_analytics_ml.dataset.variants import CrossCompetitionConfig, build_dataset_variants
from football_analytics_ml.features.registry import FEATURE_NAMES

GENERATED_AT = pd.Timestamp("2026-01-01T00:00:00Z").to_pydatetime()


def audit_leakage(delay_3h: pd.DataFrame | None, delay_24h: pd.DataFrame | None) -> tuple[list[Check], dict[str, Any]]:
    checks = [
        _case("leakage.future_result", "Changing a future score leaves the earlier feature row unchanged.", _future_result),
        _case("leakage.target_result", "Changing the target score changes the label and not the features.", _target_result),
        _case("leakage.future_cup", "A future cup match does not change earlier league or schedule features.", _future_cup),
        _case("leakage.future_league", "A future league match does not change earlier features.", _future_league),
        _case("leakage.snapshot_timestamp", "A snapshot published after the cutoff is ignored.", _snapshot_timestamp),
        _case("leakage.unknown_publication", "Unknown and reconstructed publication timestamps stay unused.", _unknown_publication),
        _case("leakage.shared_kickoff", "Matches with the same kickoff do not update one another's ratings.", _shared_kickoff),
        _case("leakage.reschedule", "Features follow the stored kickoff of a rescheduled match.", _reschedule),
        _case("leakage.extra_time", "UNKNOWN scores stay out of goal features. AFTER_EXTRA_TIME uses the stored regulation goals.", _extra_time),
        _case("leakage.incomplete_history", "A team with no stored prior fixture gets null schedule features, not zero.", _incomplete_history),
        _case("leakage.delay_sensitivity_synthetic", "A result inside the 3-hour window and outside the 24-hour window changes only the shorter assumption.", _delay_window),
    ]
    sensitivity: dict[str, Any] = {
        "provenance": (
            "result_availability_delay_hours is a modeling assumption. "
            "MatchStatistics have no publication timestamp. "
            "A historical feature is not verified merely because it passes under a three-hour delay."
        )
    }
    if delay_3h is None or delay_24h is None:
        checks.append(
            not_checked(
                "leakage.delay_sensitivity_stored_datasets",
                "The 3-hour and 24-hour dataset artifacts were not both available.",
                critical=False,
                evidence={"three_hour": delay_3h is not None, "twenty_four_hour": delay_24h is not None},
            )
        )
    else:
        comparison = _compare_delay_frames(delay_3h, delay_24h)
        sensitivity["stored_datasets"] = comparison
        checks.append(
            warning(
                "leakage.availability_provenance",
                "Stored datasets differ only under two assumed delays. Neither delay is a recorded publication time.",
                affected_count=int(comparison["feature_cells_different"]),
                evidence=comparison,
                recommended_action="Keep the delay in the model metadata and do not describe the three-hour figure as observed provenance.",
                severity="major",
            )
        )
    case_ids = {
        "leakage.future_result",
        "leakage.target_result",
        "leakage.future_cup",
        "leakage.future_league",
        "leakage.snapshot_timestamp",
        "leakage.unknown_publication",
        "leakage.shared_kickoff",
        "leakage.reschedule",
        "leakage.extra_time",
        "leakage.incomplete_history",
        "leakage.delay_sensitivity_synthetic",
    }
    if all(item.status.value == "PASS" for item in checks if item.check_id in case_ids):
        checks.append(
            passed(
                "leakage.synthetic_suite",
                "The synthetic cutoff, future-result, cup, snapshot, and extra-time cases behaved as the point-in-time rules require.",
            )
        )
    return checks, sensitivity


def _case(check_id: str, description: str, function) -> Check:
    try:
        function()
    except AssertionError as exc:
        return failed(check_id, description, evidence={"assertion": str(exc)}, recommended_action="Treat the failing scenario as a leakage defect.")
    except Exception as exc:
        return failed(check_id, description, evidence={"error": f"{type(exc).__name__}: {exc}"}, recommended_action="The leakage scenario could not be completed.")
    return passed(check_id, description)


def _future_result() -> None:
    early = _league("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0)
    first = _league_dataset([early, _league("m2", "2018-08-20T15:00:00Z", "Arsenal", "Chelsea", 0, 0)])
    second = _league_dataset([early, _league("m2", "2018-08-20T15:00:00Z", "Arsenal", "Chelsea", 6, 0)])
    _assert_features_equal(first, second, "m1")


def _target_result() -> None:
    base = [_league("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0)]
    first = _league_dataset([*base, _league("m2", "2018-08-11T15:00:00Z", "Arsenal", "Chelsea", 0, 0)])
    second = _league_dataset([*base, _league("m2", "2018-08-11T15:00:00Z", "Arsenal", "Chelsea", 4, 1)])
    _assert_features_equal(first, second, "m2")
    assert _label(first, "m2") == "D"
    assert _label(second, "m2") == "H"


def _future_cup() -> None:
    early = _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0)
    target = _league("target", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 0, 0)
    without = _variants([early, target])
    with_future = _variants([early, target, _cup("future", "2018-08-20T19:00:00Z", "Arsenal", "Ajax", 5, 0)])
    _assert_features_equal(without.league_only, with_future.league_only, "target")
    _assert_value(with_future.full_context, "target", "home_european_matches_last_14", 0)


def _future_league() -> None:
    early = _league("m1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0)
    first = _league_dataset([early])
    second = _league_dataset([early, _league("m2", "2018-08-20T15:00:00Z", "Arsenal", "Chelsea", 4, 0)])
    _assert_features_equal(first, second, "m1")


def _snapshot_timestamp() -> None:
    match = _league("m1", "2018-08-10T15:00:00Z", "Arsenal", "Everton", 1, 0)
    late = _snapshot("late", "Arsenal", "2018-08-10T16:00:00Z", "2018-08-10T16:00:00Z", 2.4)
    early = _snapshot("early", "Everton", "2018-08-09T12:00:00Z", "2018-08-09T12:00:00Z", 1.1)
    dataset = _league_dataset([match], [late, early])
    row = _row(dataset, "m1")
    assert pd.isna(row["home_published_overall_ppg"])
    assert float(row["away_published_overall_ppg"]) == 1.1


def _unknown_publication() -> None:
    match = _league("m1", "2018-08-10T15:00:00Z", "Arsenal", "Everton", 1, 0)
    snapshots = [
        _snapshot("unknown", "Arsenal", "2018-08-01T00:00:00Z", None, 2.2, availability="UNKNOWN"),
        _snapshot("reconstructed", "Arsenal", "2018-08-01T00:00:00Z", "2018-08-01T00:00:00Z", 2.8, availability="RECONSTRUCTED"),
        _snapshot("unpublished", "Arsenal", "2018-08-01T00:00:00Z", None, 1.7, availability="PUBLISHED"),
    ]
    dataset = _league_dataset([match], snapshots)
    assert pd.isna(_row(dataset, "m1")["home_published_overall_ppg"])


def _shared_kickoff() -> None:
    same = "2018-08-11T15:00:00Z"
    dataset = _league_dataset(
        [
            _league("m1", same, "Arsenal", "Everton", 3, 0),
            _league("m2", same, "Chelsea", "Liverpool", 0, 2),
            _league("m3", "2018-08-18T15:00:00Z", "Arsenal", "Chelsea", 1, 1),
        ]
    )
    assert float(_row(dataset, "m1")["home_elo"]) == 1500.0
    assert float(_row(dataset, "m2")["away_elo"]) == 1500.0
    assert float(_row(dataset, "m3")["home_elo"]) != 1500.0


def _reschedule() -> None:
    target = _league("target", "2018-08-10T15:00:00Z", "Arsenal", "Liverpool", 1, 0)
    before = _league_dataset([_league("moved", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 5, 0), target])
    after = _league_dataset([_league("moved", "2018-08-20T15:00:00Z", "Arsenal", "Everton", 5, 0), target])
    assert float(_row(before, "target")["home_avg_goals_scored_last_5"]) == 5.0
    assert pd.isna(_row(after, "target")["home_avg_goals_scored_last_5"])


def _extra_time() -> None:
    variants = _variants(
        [
            _league("l1", "2018-08-01T15:00:00Z", "Arsenal", "Everton", 1, 0),
            _cup("unknown", "2018-08-05T15:00:00Z", "Arsenal", "Porto", 9, 0, semantics="UNKNOWN"),
            _cup("extra", "2018-08-08T15:00:00Z", "Arsenal", "Benfica", 1, 1, semantics="AFTER_EXTRA_TIME"),
            _league("target", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 2, 1),
        ]
    )
    row = _row(variants.full_context, "target")
    assert int(row["home_matches_last_14_all_comp"]) == 3
    assert float(row["home_goals_last_5_all_comp"]) == 1.0


def _incomplete_history() -> None:
    variants = _variants([_league("only", "2018-08-12T15:00:00Z", "Arsenal", "Everton", 1, 0)])
    row = _row(variants.league_schedule, "only")
    assert pd.isna(row["home_rest_days_all_comp"])
    assert pd.isna(row["home_cup_matches_last_14"])
    assert pd.isna(row["home_played_european_before_cutoff"])


def _delay_window() -> None:
    prior = _league("prior", "2018-08-10T12:00:00Z", "Arsenal", "Everton", 4, 0)
    target = _league("target", "2018-08-11T18:00:00Z", "Arsenal", "Chelsea", 1, 0)
    short = _league_dataset([prior, target], delay_hours=3.0)
    long = _league_dataset([prior, target], delay_hours=24.0)
    assert float(_row(short, "target")["home_avg_goals_scored_last_5"]) == 4.0
    assert pd.isna(_row(long, "target")["home_avg_goals_scored_last_5"])


def _compare_delay_frames(three: pd.DataFrame, day: pd.DataFrame) -> dict[str, Any]:
    left = three.set_index("match_id").sort_index()
    right = day.set_index("match_id").sort_index()
    shared = left.index.intersection(right.index)
    feature_cells = 0
    changed_features: dict[str, int] = {}
    for feature in FEATURE_NAMES:
        if feature not in left.columns or feature not in right.columns:
            continue
        a = pd.to_numeric(left.loc[shared, feature], errors="coerce").astype("float64")
        b = pd.to_numeric(right.loc[shared, feature], errors="coerce").astype("float64")
        both_missing = a.isna() & b.isna()
        null_mismatch = a.isna() != b.isna()
        value_gap = a.sub(b).abs().gt(1e-8)
        different = ~both_missing & (null_mismatch | value_gap.fillna(False))
        count = int(different.fillna(False).sum())
        if count:
            changed_features[feature] = count
            feature_cells += count
    label_mismatch = int((left.loc[shared, "match_result"].astype(str) != right.loc[shared, "match_result"].astype(str)).sum())
    return {
        "shared_matches": int(len(shared)),
        "only_three_hour": int(len(left.index.difference(right.index))),
        "only_twenty_four_hour": int(len(right.index.difference(left.index))),
        "label_mismatches": label_mismatch,
        "feature_cells_different": feature_cells,
        "features_with_differences": changed_features,
    }


def _league_dataset(matches: list[MatchRecord], snapshots: list[TeamSnapshotRecord] | None = None, delay_hours: float = 3.0):
    return build_training_dataset(
        matches,
        [],
        snapshots,
        DatasetConfig(
            cutoff_hours=24.0,
            result_availability_delay_hours=delay_hours,
            competition_scope=frozenset({"premier-league"}),
        ),
        generated_at=GENERATED_AT,
    ).frame


def _variants(matches: list[MatchRecord]):
    return build_dataset_variants(
        matches,
        config=CrossCompetitionConfig(target_competition_ids=frozenset({"premier-league"}), cutoff_hours=24.0, result_availability_delay_hours=3.0),
        generated_at=GENERATED_AT,
    )


def _league(match_id: str, kickoff: str, home: str, away: str, home_goals: int, away_goals: int) -> MatchRecord:
    return _match(match_id, kickoff, home, away, home_goals, away_goals, "premier-league", "Premier League", "DOMESTIC_LEAGUE", "REGULATION")


def _cup(match_id: str, kickoff: str, home: str, away: str, home_goals: int | None, away_goals: int | None, semantics: str = "REGULATION") -> MatchRecord:
    return _match(match_id, kickoff, home, away, home_goals, away_goals, "ucl", "Champions League", "EUROPEAN_CUP", semantics)


def _match(
    match_id: str,
    kickoff: str,
    home: str,
    away: str,
    home_goals: int | None,
    away_goals: int | None,
    competition_id: str,
    competition_name: str,
    category: str,
    semantics: str,
) -> MatchRecord:
    return MatchRecord(
        match_id=match_id,
        competition_id=competition_id,
        competition_name=competition_name,
        season_id="s1",
        season_name="2018/2019",
        home_team_id=home,
        away_team_id=away,
        home_team_name=home,
        away_team_name=away,
        kickoff_time=pd.Timestamp(kickoff).to_pydatetime(),
        kickoff_precision="INSTANT",
        status="FINISHED",
        home_goals=home_goals,
        away_goals=away_goals,
        competition_category=category,
        score_semantics=semantics,
    )


def _snapshot(
    snapshot_id: str,
    team_id: str,
    as_of: str,
    published_at: str | None,
    ppg: float,
    availability: str = "PUBLISHED",
) -> TeamSnapshotRecord:
    return TeamSnapshotRecord(
        snapshot_id=snapshot_id,
        team_id=team_id,
        season_id="s1",
        as_of=pd.Timestamp(as_of).to_pydatetime(),
        published_at=None if published_at is None else pd.Timestamp(published_at).to_pydatetime(),
        fetched_at=GENERATED_AT,
        availability=availability,
        data_source_identifier="footystats",
        statistics={"preMatchOverallPpg": ppg},
    )


def _row(frame: pd.DataFrame, match_id: str) -> pd.Series:
    rows = frame.loc[frame["match_id"].astype(str) == match_id]
    if len(rows) != 1:
        raise AssertionError(f"{match_id} produced {len(rows)} rows")
    return rows.iloc[0]


def _label(frame: pd.DataFrame, match_id: str) -> str:
    return str(_row(frame, match_id)["match_result"])


def _assert_features_equal(left: pd.DataFrame, right: pd.DataFrame, match_id: str) -> None:
    a = _row(left, match_id)[list(FEATURE_NAMES)]
    b = _row(right, match_id)[list(FEATURE_NAMES)]
    pd.testing.assert_series_equal(a, b, check_names=False)


def _assert_value(frame: pd.DataFrame, match_id: str, column: str, expected: float) -> None:
    value = _row(frame, match_id)[column]
    if pd.isna(value) or abs(float(value) - expected) > 1e-8:
        raise AssertionError(f"{column} was {value}, expected {expected}")
