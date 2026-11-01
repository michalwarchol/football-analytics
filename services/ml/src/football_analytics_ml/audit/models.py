"""Validate saved prediction artifacts without retraining."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

from football_analytics_ml.audit.checks import Check, failed, not_checked, passed, warning

PROBABILITY_TOLERANCE = 1e-6
DISTRIBUTION_TOLERANCE = 1e-4
MODELS = ("historical_baseline", "elo_baseline", "poisson", "dixon_coles")
RUNS = ("validation", "test", "walk_forward")
GOAL_MODELS = {"poisson", "dixon_coles"}


def audit_models(artifact_dir: Path) -> tuple[list[Check], dict[str, Any]]:
    prediction_dir = artifact_dir / "predictions"
    model_dir = artifact_dir / "models"
    if not prediction_dir.is_dir():
        return (
            [not_checked("models.probabilities", "Prediction artifacts are not on disk.", critical=True, evidence={"directory": str(prediction_dir)})],
            {},
        )
    versions = {
        name: _model_version(model_dir / name / "model.json")
        for name in MODELS
    }
    issues: list[dict[str, Any]] = []
    files: list[dict[str, Any]] = []
    duplicate_runs: list[dict[str, Any]] = []
    checked = 0
    for model in MODELS:
        for run in RUNS:
            path = prediction_dir / f"{model}_{run}.json"
            if not path.is_file():
                issues.append({"file": path.name, "issue": "missing_file"})
                continue
            summary, file_issues = _audit_file(path, model, run, versions.get(model))
            files.append(summary)
            issues.extend(file_issues)
            checked += int(summary["predictions"])
            if summary["duplicate_match_ids"]:
                duplicate_runs.append({"file": path.name, "duplicates": summary["duplicate_match_ids"]})
    context_note = {
        "per_match_predictions": False,
        "reason": "Phase 3.1 context models stored aggregate metrics only. Per-match probabilities were not checked.",
    }
    checks: list[Check] = []
    probability_issues = [item for item in issues if item["issue"] in {"probability", "missing_probability", "non_finite", "sum"}]
    if probability_issues:
        checks.append(
            failed(
                "models.probabilities",
                "A saved probability is missing, non-finite, outside [0, 1], or the three outcomes do not sum to 1.",
                affected_count=len(probability_issues),
                record_ids=[str(item.get("match_id")) for item in probability_issues[:15] if item.get("match_id")],
                evidence={"issues": probability_issues[:20]},
                recommended_action="Do not use the invalid prediction file. Reload the model artifact and compare a fresh prediction without retraining first.",
            )
        )
    else:
        checks.append(passed("models.probabilities", "Saved home, draw, and away probabilities are finite, inside [0, 1], and sum to 1.", evidence={"predictions": checked}))
    if duplicate_runs:
        checks.append(
            failed(
                "models.duplicate_predictions",
                "The same model and evaluation run predicted a match more than once.",
                affected_count=sum(len(item["duplicates"]) for item in duplicate_runs),
                evidence={"runs": duplicate_runs},
                recommended_action="Remove the duplicate from the artifact only after confirming which row belongs to the run.",
            )
        )
    else:
        checks.append(passed("models.duplicate_predictions", "No evaluation file contains a duplicate model/match prediction."))
    version_issues = [item for item in issues if item["issue"] == "model_version"]
    cutoff_issues = [item for item in issues if item["issue"] == "missing_cutoff"]
    if version_issues:
        checks.append(
            failed(
                "models.version_link",
                "A prediction names a different model version from its saved artifact.",
                affected_count=len(version_issues),
                evidence={"issues": version_issues[:10], "artifact_versions": versions},
                recommended_action="Keep the prediction file beside the model artifact that produced it.",
            )
        )
    else:
        checks.append(passed("models.version_link", "Prediction model versions match the saved model artifacts.", evidence={"versions": versions}))
    if cutoff_issues:
        checks.append(
            failed(
                "models.cutoff",
                "A prediction is missing its prediction cutoff.",
                affected_count=len(cutoff_issues),
                record_ids=[str(item.get("match_id")) for item in cutoff_issues[:15]],
                recommended_action="Cutoff timestamps are required on these evaluation artifacts.",
            )
        )
    else:
        checks.append(passed("models.cutoff", "Saved predictions include a prediction cutoff."))
    distribution_issues = [item for item in issues if item["issue"] == "score_distribution"]
    if distribution_issues:
        checks.append(
            failed(
                "models.score_normalization",
                "A goal-model score distribution is not normalized or does not agree with the outcome probabilities.",
                affected_count=len(distribution_issues),
                record_ids=[str(item.get("match_id")) for item in distribution_issues[:15]],
                evidence={"issues": distribution_issues[:10]},
                recommended_action="Inspect the score grid. Do not renormalize the artifact in place during this audit.",
            )
        )
    else:
        checks.append(
            passed(
                "models.score_normalization",
                "Poisson and Dixon-Coles score grids are finite, sum to 1, and agree with the 1X2 probabilities.",
                evidence={"tolerance": DISTRIBUTION_TOLERANCE},
            )
        )
    ledger_check, ledger_summary = _prediction_ledger(artifact_dir / "predictions" / "match_predictions.parquet", artifact_dir / "reports")
    checks.append(ledger_check)
    context_check, context_summary = _prediction_ledger(
        artifact_dir / "cross-competition" / "predictions" / "match_predictions.parquet",
        None,
        check_id="models.context_predictions",
        missing_status="warning",
    )
    checks.append(context_check)
    context_note = context_summary or context_note
    return checks, {"files": files, "issue_count": len(issues), "context_models": context_note, "prediction_ledger": ledger_summary}


def _audit_file(path: Path, model: str, run: str, artifact_version: str | None) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    predictions = payload.get("predictions")
    issues: list[dict[str, Any]] = []
    if not isinstance(predictions, list):
        return {"file": path.name, "predictions": 0, "duplicate_match_ids": []}, [{"file": path.name, "issue": "missing_probability"}]
    seen: dict[str, int] = {}
    for item in predictions:
        if not isinstance(item, dict):
            issues.append({"file": path.name, "issue": "probability"})
            continue
        match_id = str(item.get("matchId") or "")
        seen[match_id] = seen.get(match_id, 0) + 1
        if item.get("model") not in {None, model}:
            issues.append({"file": path.name, "match_id": match_id, "issue": "model_version", "detail": "model name differs"})
        if artifact_version is not None and item.get("modelVersion") != artifact_version:
            issues.append(
                {
                    "file": path.name,
                    "match_id": match_id,
                    "issue": "model_version",
                    "prediction": item.get("modelVersion"),
                    "artifact": artifact_version,
                }
            )
        if not item.get("predictionCutoff"):
            issues.append({"file": path.name, "match_id": match_id, "issue": "missing_cutoff"})
        _probability_issues(issues, path.name, match_id, item.get("probabilities"))
        if model in GOAL_MODELS:
            _distribution_issues(issues, path.name, match_id, item)
    duplicates = sorted(match_id for match_id, count in seen.items() if count > 1)
    summary = {"file": path.name, "run": run, "model": model, "predictions": len(predictions), "duplicate_match_ids": duplicates}
    return summary, issues


def _probability_issues(issues: list[dict[str, Any]], filename: str, match_id: str, probabilities: Any) -> None:
    if not isinstance(probabilities, dict):
        issues.append({"file": filename, "match_id": match_id, "issue": "missing_probability"})
        return
    values = [probabilities.get("homeWin"), probabilities.get("draw"), probabilities.get("awayWin")]
    if any(not isinstance(value, (int, float)) or not math.isfinite(float(value)) for value in values):
        issues.append({"file": filename, "match_id": match_id, "issue": "non_finite"})
        return
    numbers = [float(value) for value in values if isinstance(value, (int, float))]
    if any(value < -PROBABILITY_TOLERANCE or value > 1 + PROBABILITY_TOLERANCE for value in numbers):
        issues.append({"file": filename, "match_id": match_id, "issue": "probability", "values": numbers})
    if abs(sum(numbers) - 1.0) > 1e-5:
        issues.append({"file": filename, "match_id": match_id, "issue": "sum", "sum": sum(numbers)})


def _distribution_issues(issues: list[dict[str, Any]], filename: str, match_id: str, item: dict[str, Any]) -> None:
    distribution = item.get("scoreDistribution")
    probabilities = item.get("probabilities")
    if not isinstance(distribution, dict) or not isinstance(probabilities, dict):
        issues.append({"file": filename, "match_id": match_id, "issue": "score_distribution", "detail": "missing"})
        return
    matrix = distribution.get("matrix")
    captured = distribution.get("capturedMass")
    if not isinstance(matrix, list) or not matrix:
        issues.append({"file": filename, "match_id": match_id, "issue": "score_distribution", "detail": "matrix"})
        return
    total = 0.0
    home = draw = away = 0.0
    for home_goals, row in enumerate(matrix):
        if not isinstance(row, list):
            issues.append({"file": filename, "match_id": match_id, "issue": "score_distribution", "detail": "row"})
            return
        for away_goals, value in enumerate(row):
            if not isinstance(value, (int, float)) or not math.isfinite(float(value)) or float(value) < -1e-12:
                issues.append({"file": filename, "match_id": match_id, "issue": "score_distribution", "detail": "cell"})
                return
            number = float(value)
            total += number
            if home_goals > away_goals:
                home += number
            elif home_goals < away_goals:
                away += number
            else:
                draw += number
    if abs(total - 1.0) > DISTRIBUTION_TOLERANCE:
        issues.append({"file": filename, "match_id": match_id, "issue": "score_distribution", "detail": "mass", "mass": total})
        return
    if not isinstance(captured, (int, float)) or not (0 < float(captured) <= 1):
        issues.append({"file": filename, "match_id": match_id, "issue": "score_distribution", "detail": "captured_mass"})
        return
    expected = {"homeWin": home, "draw": draw, "awayWin": away}
    for key, value in expected.items():
        actual = probabilities.get(key)
        if not isinstance(actual, (int, float)) or abs(float(actual) - value) > DISTRIBUTION_TOLERANCE:
            issues.append({"file": filename, "match_id": match_id, "issue": "score_distribution", "detail": key, "grid": value, "reported": actual})
            return


def _prediction_ledger(
    path: Path,
    reports_dir: Path | None,
    *,
    check_id: str = "models.prediction_ledger",
    missing_status: str = "warning",
) -> tuple[Check, dict[str, Any]]:
    if not path.is_file():
        description = "Per-match prediction ledger is not on disk, so probabilities were not recalculated from a Parquet file."
        if missing_status == "warning":
            return (
                warning(
                    check_id,
                    description,
                    evidence={"path": str(path)},
                    recommended_action="Export the ledger without replacing model parameter files.",
                    severity="minor",
                ),
                {"path": str(path), "present": False},
            )
        return not_checked(check_id, description, critical=False, evidence={"path": str(path)}), {"path": str(path), "present": False}
    import pandas as pd

    from football_analytics_ml.evaluation.prediction_ledger import compare_with_stored_reports, recalculate_metrics
    from football_analytics_ml.models.base import ModelError

    frame = pd.read_parquet(path)
    try:
        metrics = recalculate_metrics(frame)
    except (OSError, ValueError, ModelError) as exc:
        return (
            failed(
                check_id,
                "Stored prediction probabilities could not be recalculated.",
                evidence={"path": str(path), "error": f"{type(exc).__name__}: {exc}"},
                recommended_action="Do not use the ledger until every probability is finite, inside [0, 1], and unique per model, run, and fixture.",
            ),
            {"path": str(path), "present": True},
        )
    mismatches = compare_with_stored_reports(metrics, reports_dir) if reports_dir is not None else []
    summary = {"path": str(path), "present": True, "rows": int(len(frame)), "metrics": metrics, "metric_mismatches": mismatches}
    if mismatches:
        return (
            failed(
                check_id,
                "Metrics recalculated from the prediction ledger do not match the stored evaluation report.",
                affected_count=len(mismatches),
                evidence={"mismatches": mismatches[:10]},
                recommended_action="Keep the ledger and the report from the same evaluation run. Do not edit probabilities in place.",
            ),
            summary,
        )
    description = (
        "Per-match probabilities are finite, sum to 1, are unique per model run and fixture, and reproduce the stored metrics."
        if reports_dir is not None
        else "Per-match probabilities are finite, sum to 1, and are unique per model, run, and fixture."
    )
    return (
        passed(check_id, description, evidence={"rows": int(len(frame)), "groups": len(metrics)}),
        summary,
    )


def _model_version(path: Path) -> str | None:
    if not path.is_file():
        return None
    payload = json.loads(path.read_text(encoding="utf-8"))
    version = payload.get("model_version")
    return str(version) if version is not None else None
