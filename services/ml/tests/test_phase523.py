from datetime import date, datetime, timezone

import pytest

from football_analytics_ml.prospective.evaluate import build_evaluation_report
from football_analytics_ml.prospective.shadow import build_shadow_comparison
from football_analytics_ml.prospective.weekend_coverage import (
    PROVIDER_REQUESTS,
    build_weekend_coverage,
    render_weekend_markdown,
    warsaw_weekend_bounds,
)


def utc(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _row(match_id: str, model: str, version: str, **overrides: object) -> dict[str, object]:
    body: dict[str, object] = {
        "match_id": match_id,
        "origin": "PROSPECTIVE",
        "policy_name": "manual-daily-v1",
        "timing": "ON_TIME",
        "record_status": "ACTIVE",
        "model_name": model,
        "model_version": version,
        "home_win": 0.5,
        "draw": 0.3,
        "away_win": 0.2,
        "created_at": utc("2026-11-06T23:24:00Z"),
        "actual_lead_hours": 20,
        "competition_name": "Premier League",
        "home_team": "Arsenal",
        "away_team": "Chelsea",
        "feature_snapshot_fingerprint": model,
    }
    body.update(overrides)
    return body


def _finished(match_id: str) -> dict[str, object]:
    return {"match_id": match_id, "status": "FINISHED", "home_goals": 1, "away_goals": 0, "score_semantics": "REGULATION"}


def test_shadow_counts_unique_fixtures_instead_of_pair_totals():
    predictions = []
    for match_id in ("done", "waiting"):
        for model, version in (("xgboost_c", "1.0.0"), ("xgboost_c", "1.1.0"), ("elo", "1.0.0"), ("elo", "1.1.0")):
            predictions.append(_row(match_id, model, version, feature_snapshot_fingerprint="shared"))
    report = build_shadow_comparison(
        predictions,
        [_finished("done"), {"match_id": "waiting", "status": "SCHEDULED", "home_goals": None, "away_goals": None}],
        policy_name="manual-daily-v1",
    )
    assert report["prospective_sample_size"] == 2
    assert report["completed_fixtures"] == 1
    assert report["pending_fixtures"] == 1
    assert report["comparison_pair_count"] == 3
    assert report["model_prediction_count"] == 8
    assert sum(pair["completed_matches"] for pair in report["pairs"]) == 3
    pair = report["pairs"][0]
    calibration = pair["calibration_counts"]["by_model_version"]["xgboost_c 1.0.0"]
    assert calibration["H"]["outcomes"] == 1
    assert calibration["H"]["observations"] == 1
    assert calibration["H"]["probability_sum"] == pytest.approx(0.5)
    assert "xgboost_c 1.1.0" in pair["calibration_counts"]["by_model_version"]


def test_evaluation_keeps_versions_separate_and_still_scores_explicit_pairs():
    created = utc("2026-11-06T23:24:00Z")
    predictions = [
        _row("manual", "xgboost_c", "1.0.0", created_at=created, feature_snapshot_fingerprint="same"),
        _row("manual", "xgboost_c", "1.1.0", created_at=created, feature_snapshot_fingerprint="same"),
        _row("manual", "elo", "1.0.0", created_at=created, feature_snapshot_fingerprint="same"),
        _row("manual", "elo", "1.1.0", created_at=created, feature_snapshot_fingerprint="same"),
    ]
    report = build_evaluation_report(predictions, [_finished("manual")], policy_name="manual-daily-v1")
    assert report["completed_comparison_matches"] == 0
    assert report["comparison_exclusions"]["ambiguous_model_versions"] == 1
    assert report["per_model"]["xgboost_c"]["log_loss"] is None
    assert report["per_model"]["xgboost_c"]["ambiguous"] is True
    version = report["per_model_version"]["xgboost_c 1.0.0"]
    assert version["model_version"] == "1.0.0"
    assert version["policy_name"] == "manual-daily-v1"
    assert version["matches"] == 1
    assert version["log_loss"] is not None
    pairs = {item["label"]: item for item in report["version_comparisons"]["pairs"]}
    assert pairs["xgboost_c 1.0.0 vs xgboost_c 1.1.0"]["completed_matches"] == 1
    assert len(report["per_match_versions"]) == 1
    assert set(report["per_match_versions"][0]["models"]) == {
        "xgboost_c 1.0.0",
        "xgboost_c 1.1.0",
        "elo 1.0.0",
        "elo 1.1.0",
    }
    assert report["version_comparisons"]["completed_fixtures"] == 1
    assert report["version_comparisons"]["comparison_pair_count"] == 3


def test_weekend_coverage_uses_warsaw_bounds_and_does_not_call_a_provider():
    start, end = warsaw_weekend_bounds(date(2026, 11, 7), date(2026, 11, 8))
    assert start == utc("2026-11-06T23:00:00Z")
    assert end == utc("2026-11-08T23:00:00Z")
    kickoff = utc("2026-11-07T15:00:00Z")
    versions = (("xgboost_c", "1.0.0"), ("xgboost_c", "1.1.0"), ("elo", "1.0.0"), ("elo", "1.1.0"))

    def predictions(match_id: str, kickoff_time: datetime, **overrides: object) -> list[dict[str, object]]:
        rows = []
        for model, version in versions:
            row = {
                "policy_name": "manual-daily-v1",
                "timing": "ON_TIME",
                "record_status": "ACTIVE",
                "scheduled_kickoff": kickoff_time,
                "actual_lead_hours": 20,
                "model_name": model,
                "model_version": version,
            }
            row.update(overrides)
            rows.append(row)
        return rows

    fixtures = [
        {
            "match_id": "complete",
            "competition": "Premier League",
            "season": "2026/2027",
            "home_team": "Arsenal",
            "away_team": "Chelsea",
            "kickoff": kickoff,
            "status": "FINISHED",
            "home_goals": 2,
            "away_goals": 1,
            "score_semantics": "REGULATION",
            "predictions": predictions("complete", kickoff),
        },
        {
            "match_id": "missing",
            "competition": "La Liga",
            "home_team": "Real Madrid",
            "away_team": "Sevilla",
            "kickoff": utc("2026-11-08T12:00:00Z"),
            "status": "SCHEDULED",
            "home_goals": None,
            "away_goals": None,
            "predictions": [],
        },
        {
            "match_id": "cancelled",
            "competition": "Serie A",
            "home_team": "Milan",
            "away_team": "Roma",
            "kickoff": utc("2026-11-08T17:00:00Z"),
            "status": "CANCELLED",
            "predictions": [],
        },
        {
            "match_id": "moved",
            "competition": "Bundesliga",
            "home_team": "Bayern",
            "away_team": "Leipzig",
            "kickoff": utc("2026-11-08T15:00:00Z"),
            "status": "FINISHED",
            "home_goals": 1,
            "away_goals": 1,
            "score_semantics": "REGULATION",
            "predictions": predictions("moved", utc("2026-11-09T15:00:00Z"), record_status="SUPERSEDED"),
        },
        {
            "match_id": "outside",
            "competition": "Ligue 1",
            "home_team": "Lyon",
            "away_team": "Nice",
            "kickoff": utc("2026-11-09T18:00:00Z"),
            "status": "SCHEDULED",
            "predictions": [],
        },
        {
            "match_id": "early",
            "competition": "Premier League",
            "home_team": "Everton",
            "away_team": "Fulham",
            "kickoff": utc("2026-11-07T01:00:00Z"),
            "status": "FINISHED",
            "home_goals": 0,
            "away_goals": 0,
            "score_semantics": "REGULATION",
            "predictions": [],
        },
    ]
    report = build_weekend_coverage(
        fixtures,
        policy_name="manual-daily-v1",
        window_start=start,
        window_end=end,
        reference_time=utc("2026-11-06T23:24:00Z"),
        as_of=utc("2026-11-09T12:00:00Z"),
    )
    assert report["provider_requests"] == 0
    assert report["footystats_called"] is False
    assert PROVIDER_REQUESTS == 0
    assert report["target_fixtures"] == 5
    assert report["valid_completed_outcomes"] == 3
    assert report["with_prospective_predictions"] == 2
    assert report["with_all_four_model_versions"] == 1
    assert report["missing_predictions"] == 3
    assert report["excluded_due_to_status"] == 1
    assert report["superseded_after_rescheduling"] == 1
    assert report["excluded_due_to_timing"] >= 1
    assert report["pending_provider_result_updates"] == 1
    markdown = render_weekend_markdown(report)
    assert "missing_predictions" in markdown
    assert "Arsenal vs Chelsea" in markdown
    assert all(item["match_id"] != "outside" for item in report["fixtures"])


def test_evaluation_names_the_policy_it_excluded():
    report = build_evaluation_report(
        [
            _row("lead", "xgboost_c", "1.0.0", policy_name="lead-24h", home_win=0.6, draw=0.2, away_win=0.2),
            _row("lead", "elo", "1.0.0", policy_name="lead-24h", home_win=0.2, draw=0.3, away_win=0.5),
            _row("manual", "xgboost_c", "1.0.0"),
            _row("manual", "elo", "1.0.0"),
        ],
        [{"match_id": "lead", "status": "FINISHED", "home_goals": 1, "away_goals": 0, "score_semantics": "REGULATION"}, {"match_id": "manual", "status": "FINISHED", "home_goals": 0, "away_goals": 1, "score_semantics": "REGULATION"}],
        policy_name="lead-24h",
    )
    assert report["excluded"]["other_policy"] == 2
    assert report["excluded_by_policy"] == {"manual-daily-v1": 2}
    assert report["policy_selection"]["cli_default"] == "lead-24h"
    assert report["completed_comparison_matches"] == 1


def test_weekend_metrics_use_unique_fixtures_and_skip_rows_without_probabilities():
    start, end = warsaw_weekend_bounds(date(2026, 11, 7), date(2026, 11, 8))
    kickoff = utc("2026-11-07T17:00:00Z")
    versions = (("xgboost_c", "1.0.0"), ("xgboost_c", "1.1.0"), ("elo", "1.0.0"), ("elo", "1.1.0"))
    predictions = []
    for model, version in versions:
        predictions.append(
            {
                "policy_name": "manual-daily-v1",
                "timing": "ON_TIME",
                "record_status": "ACTIVE",
                "scheduled_kickoff": kickoff,
                "actual_lead_hours": 20,
                "model_name": model,
                "model_version": version,
                "home_win": 0.2,
                "draw": 0.2,
                "away_win": 0.6,
                "created_at": utc("2026-11-06T20:00:00Z"),
                "feature_snapshot_fingerprint": "same",
            }
        )
    report = build_weekend_coverage(
        [
            {
                "match_id": "played",
                "competition": "Premier League",
                "home_team": "Arsenal",
                "away_team": "Chelsea",
                "kickoff": kickoff,
                "status": "FINISHED",
                "home_goals": 0,
                "away_goals": 1,
                "score_semantics": "REGULATION",
                "predictions": predictions,
            },
            {
                "match_id": "waiting",
                "competition": "La Liga",
                "home_team": "Betis",
                "away_team": "Valencia",
                "kickoff": utc("2026-11-08T20:00:00Z"),
                "status": "SCHEDULED",
                "predictions": predictions,
            },
        ],
        policy_name="manual-daily-v1",
        window_start=start,
        window_end=end,
        reference_time=utc("2026-11-06T23:24:00Z"),
        as_of=utc("2026-11-09T12:00:00Z"),
    )
    assert report["target_fixtures"] == 2
    assert report["completed_fixtures"] == 1
    assert report["predictions_without_outcomes"] == 1
    assert report["model_metrics"]["scored_fixtures"] == 1
    assert {item["model_version"] for item in report["model_metrics"]["by_version"]} == {"1.0.0", "1.1.0"}
    assert all(item["matches"] == 1 for item in report["model_metrics"]["by_version"])
    pair = next(item for item in report["model_metrics"]["strict_pairs"] if item["label"].startswith("xgboost_c"))
    assert pair["completed_matches"] == 1
    assert pair["log_loss"]["left"] is not None


def test_cancelled_weekend_fixture_is_not_an_evaluation():
    start, end = warsaw_weekend_bounds(date(2026, 11, 7), date(2026, 11, 8))
    report = build_weekend_coverage(
        [
            {
                "match_id": "abandoned",
                "competition": "Ligue 1",
                "home_team": "Lille",
                "away_team": "Lens",
                "kickoff": utc("2026-11-07T20:00:00Z"),
                "status": "ABANDONED",
                "home_goals": 1,
                "away_goals": 0,
                "predictions": [],
            }
        ],
        policy_name="manual-daily-v1",
        window_start=start,
        window_end=end,
        reference_time=utc("2026-11-06T23:24:00Z"),
        as_of=utc("2026-11-09T12:00:00Z"),
    )
    assert report["valid_completed_outcomes"] == 0
    assert report["fixtures"][0]["outcome"] == "abandoned"
    assert report["provider_requests"] == 0
