"""JSON and text summaries of a finished evaluation."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def comparison_markdown(report: dict[str, Any]) -> str:
    lines = [
        "# Model comparison",
        "",
        report["ranking_metric"] + ".",
        "",
        "Validation metrics below are calculated on the matches every model scored.",
        "Test metrics were not used to rank the models.",
        "",
        "| Rank | Model | Validation matches | Log loss | Brier | Accuracy | Test matches | Test log loss | Test Brier |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for item in report["models"]:
        lines.append(
            "| {rank} | {model} | {matches} | {log_loss} | {brier} | {accuracy} | {test_matches} | {test_log_loss} | {test_brier} |".format(
                rank=item["validation_rank"],
                model=item["model"],
                matches=item["common_validation_matches"],
                log_loss=_fmt(item["validation_log_loss"]),
                brier=_fmt(item["validation_brier_score"]),
                accuracy=_fmt(item["validation_accuracy"]),
                test_matches=item.get("test_matches", ""),
                test_log_loss=_fmt(item.get("test_log_loss")),
                test_brier=_fmt(item.get("test_brier_score")),
            )
        )
    if report.get("sample_note"):
        lines.extend(["", report["sample_note"]])
    lines.extend(
        [
            "",
            "Log loss and Brier score measure probability quality. They are not a profit estimate.",
            "",
        ]
    )
    return "\n".join(lines)


def model_summary_markdown(report: dict[str, Any]) -> str:
    validation = report["validation"]
    lines = [
        f"# {report['model']}",
        "",
        f"Training matches: {report['training_matches']}",
        f"Validation matches: {validation['matches']}",
        f"Validation log loss: {validation['log_loss']:.6f}",
        f"Validation Brier score: {validation['brier_score']:.6f}",
        f"Validation accuracy: {validation['accuracy']:.6f}",
        "",
        "Brier score is the mean sum of squared probability errors across home win, draw, and away win, in [0, 2].",
        "",
    ]
    if report.get("test"):
        test = report["test"]
        lines.extend(
            [
                f"Test matches: {test['matches']}",
                f"Test log loss: {test['log_loss']:.6f}",
                f"Test Brier score: {test['brier_score']:.6f}",
                f"Test accuracy: {test['accuracy']:.6f}",
                "",
                "The test block was scored after hyperparameters were frozen.",
                "",
            ]
        )
    if report.get("warnings"):
        lines.append("Warnings:")
        lines.extend(f"- {warning}" for warning in report["warnings"])
        lines.append("")
    return "\n".join(lines)


def _fmt(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, float):
        return f"{value:.6f}"
    return str(value)
