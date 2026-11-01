"""Markdown reports for the Phase 4 experiment."""

from __future__ import annotations

from typing import Any


def comparison_markdown(report: dict[str, Any]) -> str:
    lines = [
        "# Advanced model comparison",
        "",
        "Models are ranked by development validation log loss on identical fixtures. Lower is better.",
        "The 2024/2025 and 2025/2026 columns are an EXPOSED RETROSPECTIVE EVALUATION. They were not used to choose a model.",
        "",
        f"Development season: {report['development_season']}. Common matches: {report['common_development_matches']}.",
        "",
        "| Rank | Model | Variant | Validation log loss | Validation Brier | Accuracy | Exposed log loss | Exposed Brier |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for item in report["models"]:
        lines.append(
            "| {rank} | {model} | {variant} | {loss:.6f} | {brier:.6f} | {accuracy:.3f} | {exposed_loss} | {exposed_brier} |".format(
                rank=item["validation_rank"],
                model=item["model"],
                variant=item["dataset_variant"],
                loss=item["validation_log_loss"],
                brier=item["validation_brier_score"],
                accuracy=item["validation_accuracy"],
                exposed_loss=_number(item.get("exposed_retrospective_log_loss")),
                exposed_brier=_number(item.get("exposed_retrospective_brier_score")),
            )
        )
    lines.extend(
        [
            "",
            "Brier score is the mean sum of squared errors across home win, draw, and away win. It lies in [0, 2].",
            "Advanced-model probabilities in this table are uncalibrated.",
            "A lower log loss is not a profit, a yield, or a recommendation to bet.",
            "",
            "## Paired differences versus Elo",
            "",
            "Difference is model log loss minus Elo log loss on the same match. Negative favors the model.",
            "Intervals are 5th to 95th percentiles of grouped resample means.",
            "",
        ]
    )
    for item in report["paired_differences_versus_elo"]:
        month = item["month_blocks"]
        competition = item["competition_blocks"]
        lines.append(
            f"- `{item['model']}`: {item['mean_log_loss_difference']:.6f}; "
            f"month blocks {_interval(month)}; competition blocks {_interval(competition)}."
        )
    lines.append("")
    return "\n".join(lines)


def ablation_markdown(report: dict[str, Any]) -> str:
    lines = [
        "# Dataset ablation",
        "",
        report["interpretation"],
        "",
        "Hyperparameters are frozen from variant A. Exposed seasons are not used.",
        "",
    ]
    for algorithm, groups in report["algorithms"].items():
        lines.extend(
            [
                f"## {algorithm}",
                "",
                "| Group | Log loss | Brier | Minus league only | Improves log loss | Month interval covers 0 |",
                "| --- | ---: | ---: | ---: | --- | --- |",
            ]
        )
        for item in groups:
            interval = item["month_block_interval"]
            covers = "n/a" if not interval["interval_available"] else str(bool(interval["covers_zero"])).lower()
            lines.append(
                f"| {item['group']} | {item['log_loss']:.6f} | {item['brier_score']:.6f} | "
                f"{item['log_loss_minus_league_only']:.6f} | {str(item['improves_validation_log_loss']).lower()} | {covers} |"
            )
        lines.append("")
    return "\n".join(lines)


def importance_markdown(report: dict[str, Any]) -> str:
    lines = [
        "# Feature importance",
        "",
        "Built-in gain is the tree split gain. Permutation importance is the increase in development validation log loss after shuffling one column.",
        "Neither measure is a causal effect. Correlated features share credit. Exposed seasons were not used.",
        "",
    ]
    for name, payload in report["models"].items():
        lines.extend([f"## {name}", "", "Permutation, largest log-loss increase first:", ""])
        for item in payload["permutation"][:15]:
            lines.append(f"- `{item['feature']}`: {item['mean_log_loss_increase']:.6f}")
        summed = payload["summed_permutation_increase"]
        lines.extend(
            [
                "",
                f"Summed permutation increase, league features: {summed['league_features']:.6f}.",
                f"Summed permutation increase, cross-competition features: {summed['cross_competition_features']:.6f}.",
                "",
            ]
        )
    return "\n".join(lines)


def _number(value: object) -> str:
    if value is None:
        return "—"
    return f"{float(value):.6f}"


def _interval(payload: dict[str, Any]) -> str:
    if not payload.get("interval_available"):
        return "not estimated"
    return f"[{payload['interval_low']:.6f}, {payload['interval_high']:.6f}]"
