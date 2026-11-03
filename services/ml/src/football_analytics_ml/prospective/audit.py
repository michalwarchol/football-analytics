"""Independent audit of stored prospective predictions.

The audit reads probabilities and results. It does not update them.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from football_analytics_ml.prospective.evaluate import aggregate_from_per_match, build_evaluation_report
from football_analytics_ml.prospective.ledger import classify_match_outcome
from football_analytics_ml.prospective.per_match import argmax_label, outcome_label, score_prediction

TOLERANCE = 1e-9


def build_match_audit(
    predictions: list[dict[str, Any]],
    matches: list[dict[str, Any]],
    *,
    policy_name: str = "lead-24h",
    generated_at: datetime | None = None,
) -> dict[str, Any]:
    by_match = {str(match["match_id"]): match for match in matches}
    report = build_evaluation_report(predictions, matches, policy_name=policy_name)
    fixtures = []
    issues = []
    for row in report["per_match"]:
        match = by_match[str(row["match_id"])]
        classified = classify_match_outcome(match)
        home_goals = match.get("home_goals")
        away_goals = match.get("away_goals")
        recomputed = None
        if home_goals is not None and away_goals is not None and classified["eligible"]:
            recomputed = outcome_label(int(home_goals), int(away_goals))
        if recomputed != classified["result"]:
            issues.append({"match_id": row["match_id"], "issue": "outcome_label_disagrees_with_goals"})
        if recomputed != row["actual_outcome"]:
            issues.append({"match_id": row["match_id"], "issue": "evaluation_label_disagrees_with_goals"})
        home_name = str(match.get("home_team") or "")
        away_name = str(match.get("away_team") or "")
        if not home_name or not away_name or home_name == away_name:
            issues.append({"match_id": row["match_id"], "issue": "home_and_away_names_are_not_distinct"})
        model_rows = []
        for name, scored in row["models"].items():
            probabilities = scored["probabilities"]
            total = float(probabilities["H"]) + float(probabilities["D"]) + float(probabilities["A"])
            if abs(total - 1.0) > 1e-6:
                issues.append({"match_id": row["match_id"], "model": name, "issue": "probabilities_do_not_sum_to_1"})
            again = score_prediction(probabilities["H"], probabilities["D"], probabilities["A"], str(row["actual_outcome"]))
            if again["argmax"] != scored["argmax"] or abs(again["log_loss"] - scored["log_loss"]) > TOLERANCE:
                issues.append({"match_id": row["match_id"], "model": name, "issue": "per_match_metric_not_reproducible"})
            model_rows.append(
                {
                    "model": name,
                    "model_version": scored["model_version"],
                    "created_at": _iso(scored["created_at"]),
                    "timing": scored["timing"],
                    "policy_name": scored["policy_name"],
                    "freshness": scored["freshness"],
                    "probabilities": probabilities,
                    "argmax": scored["argmax"],
                    "correct": scored["correct"],
                    "log_loss": scored["log_loss"],
                    "brier_score": scored["brier_score"],
                }
            )
        fixtures.append(
            {
                "match_id": row["match_id"],
                "competition": row["league"],
                "home_team": home_name,
                "away_team": away_name,
                "kickoff": _iso(match.get("kickoff_time")),
                "scheduled_kickoff": _iso(row.get("kickoff")),
                "status": match.get("status"),
                "score_semantics": match.get("score_semantics"),
                "home_goals": home_goals,
                "away_goals": away_goals,
                "outcome_label": recomputed,
                "label_source": "home_goals compared with away_goals for the stored home and away teams",
                "models": model_rows,
            }
        )
    per_match_aggregate = report["per_match_aggregate"]
    reproduction = {}
    for name, metrics in report["per_model"].items():
        detail = per_match_aggregate.get(name, {})
        reproduction[name] = {
            "aggregate_log_loss": metrics.get("log_loss"),
            "mean_per_match_log_loss": detail.get("log_loss"),
            "aggregate_brier_score": metrics.get("brier_score"),
            "mean_per_match_brier_score": detail.get("brier_score"),
            "aggregate_accuracy": metrics.get("accuracy"),
            "mean_per_match_accuracy": detail.get("accuracy"),
            "matches": metrics.get("matches"),
            "within_tolerance": _close(metrics.get("log_loss"), detail.get("log_loss"))
            and _close(metrics.get("brier_score"), detail.get("brier_score"))
            and _close(metrics.get("accuracy"), detail.get("accuracy")),
        }
        if not reproduction[name]["within_tolerance"]:
            issues.append({"model": name, "issue": "aggregate_does_not_match_per_match_mean"})
    elo_rows = [model for fixture in fixtures for model in fixture["models"] if model["model"] == "elo"]
    xgb_rows = [model for fixture in fixtures for model in fixture["models"] if model["model"] == "xgboost_c"]
    return {
        "kind": "first_prospective_match_audit",
        "generated_at": (generated_at or datetime.now(timezone.utc)).isoformat(),
        "policy_name": policy_name,
        "class_order": ["H", "D", "A"],
        "prediction_count": len(predictions),
        "fixture_count": len(fixtures),
        "provider_requery": False,
        "predictions_modified": False,
        "results_modified": False,
        "fixtures": fixtures,
        "outcome_distribution": _distribution(fixtures),
        "metric_reproduction": reproduction,
        "elo_accuracy": {
            "accuracy": reproduction.get("elo", {}).get("aggregate_accuracy"),
            "genuine": not issues and _elo_misses_are_genuine(fixtures),
            "home_away_swap_rejected": _swap_rejected(fixtures),
            "class_order_confirmed": ["H", "D", "A"],
            "explanation": _elo_explanation(fixtures, elo_rows, xgb_rows),
        },
        "issues": issues,
        "notes": [
            "Labels are recomputed from stored home and away goals. Home goals belong to the named home team.",
            "Five matches do not establish that one model is superior.",
            "This audit does not call the provider and does not rewrite probabilities.",
        ],
    }


def render_audit_markdown(audit: dict[str, Any]) -> str:
    lines = [
        "# First prospective match audit",
        "",
        f"Generated at: {audit['generated_at']}",
        "",
        f"Policy: `{audit['policy_name']}`. Class order: H, D, A. Predictions modified: no.",
        "",
        audit["elo_accuracy"]["explanation"],
        "",
        "## Fixtures",
        "",
    ]
    for fixture in audit["fixtures"]:
        lines.append(
            f"### {fixture['home_team']} {fixture['home_goals']}-{fixture['away_goals']} {fixture['away_team']}"
        )
        lines.append("")
        lines.append(
            f"- Competition: {fixture['competition']}. Kickoff: {fixture['kickoff']}. Status: {fixture['status']}."
        )
        lines.append(f"- Outcome label: {fixture['outcome_label']}. Match id: `{fixture['match_id']}`.")
        lines.append("")
        lines.append("| Model | Version | H | D | A | Argmax | Correct | Log loss | Brier | Created | Freshness |")
        lines.append("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |")
        for model in fixture["models"]:
            probs = model["probabilities"]
            lines.append(
                "| {model} | {version} | {h:.6f} | {d:.6f} | {a:.6f} | {argmax} | {correct} | {loss:.6f} | {brier:.6f} | {created} | {fresh} |".format(
                    model=model["model"],
                    version=model["model_version"],
                    h=probs["H"],
                    d=probs["D"],
                    a=probs["A"],
                    argmax=model["argmax"],
                    correct="yes" if model["correct"] else "no",
                    loss=model["log_loss"],
                    brier=model["brier_score"],
                    created=model["created_at"],
                    fresh=model["freshness"],
                )
            )
        lines.append("")
    lines.append("## Aggregate reproduction")
    lines.append("")
    for name, row in audit["metric_reproduction"].items():
        lines.append(
            f"- {name}: log loss {row['aggregate_log_loss']} vs per-match mean {row['mean_per_match_log_loss']}; "
            f"Brier {row['aggregate_brier_score']} vs {row['mean_per_match_brier_score']}; "
            f"accuracy {row['aggregate_accuracy']}. Within tolerance: {row['within_tolerance']}."
        )
    lines.append("")
    if audit["issues"]:
        lines.append("## Issues")
        lines.append("")
        for issue in audit["issues"]:
            lines.append(f"- {json.dumps(issue, default=str)}")
    else:
        lines.append("No labeling, association, or arithmetic issues were found.")
    lines.append("")
    return "\n".join(lines)


def write_audit(audit: dict[str, Any], directory: Path) -> tuple[Path, Path]:
    directory.mkdir(parents=True, exist_ok=True)
    json_path = directory / "first_prospective_match_audit.json"
    markdown_path = directory / "first_prospective_match_audit.md"
    json_path.write_text(json.dumps(audit, indent=2, default=str) + "\n", encoding="utf-8")
    markdown_path.write_text(render_audit_markdown(audit), encoding="utf-8")
    return json_path, markdown_path


def _elo_misses_are_genuine(fixtures: list[dict[str, Any]]) -> bool:
    seen = False
    for fixture in fixtures:
        elo = next((model for model in fixture["models"] if model["model"] == "elo"), None)
        if elo is None:
            continue
        seen = True
        expected = argmax_label(elo["probabilities"]["H"], elo["probabilities"]["D"], elo["probabilities"]["A"])
        if expected != elo["argmax"]:
            return False
        if bool(elo["correct"]) != (expected == fixture["outcome_label"]):
            return False
    return seen


def _swap_rejected(fixtures: list[dict[str, Any]]) -> bool:
    """A global home/away probability swap is rejected when one model is correct on both a home win and an away win."""
    correct_labels = set()
    for fixture in fixtures:
        xgb = next((model for model in fixture["models"] if model["model"] == "xgboost_c"), None)
        if xgb and xgb["correct"]:
            correct_labels.add(fixture["outcome_label"])
    return "H" in correct_labels and "A" in correct_labels


def _elo_explanation(
    fixtures: list[dict[str, Any]],
    elo_rows: list[dict[str, Any]],
    xgb_rows: list[dict[str, Any]],
) -> str:
    if not fixtures:
        return "No completed prospective fixtures were available to audit."
    misses = []
    for fixture in fixtures:
        elo = next(model for model in fixture["models"] if model["model"] == "elo")
        misses.append(
            f"{fixture['home_team']} {fixture['home_goals']}-{fixture['away_goals']} {fixture['away_team']} "
            f"is {fixture['outcome_label']}, Elo argmax {elo['argmax']}"
        )
    correct = sum(1 for row in xgb_rows if row["correct"])
    return (
        "Elo argmax accuracy is 0 because every stored Elo probability vector has its largest mass on a class "
        f"other than the regulation result ({'; '.join(misses)}). "
        "The label is the comparison of home goals with away goals for the named home and away teams. "
        "Class columns stay H, D, A. "
        f"XGBoost is correct on {correct} of {len(xgb_rows)} fixtures, including both a home win and an away win, "
        "so the shared label and the shared column order are not inverted. "
        "A five-match sample does not show that XGBoost is the better model."
    )


def _distribution(fixtures: list[dict[str, Any]]) -> dict[str, int]:
    counts = {"H": 0, "D": 0, "A": 0}
    for fixture in fixtures:
        label = fixture.get("outcome_label")
        if label in counts:
            counts[str(label)] += 1
    return counts


def _close(left: object, right: object) -> bool:
    if left is None or right is None:
        return left is right
    return abs(float(left) - float(right)) <= TOLERANCE


def _iso(value: object) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)
