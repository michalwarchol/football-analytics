"""Reliability diagnostics.

These functions measure calibration. They do not fit a calibrator and they do
not change the supplied probabilities. Bin edges are fixed in advance.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd

from football_analytics_ml.models.base import OUTCOME_LABELS, MatchPrediction

_BIN_EDGES = np.linspace(0.0, 1.0, 11)


def reliability_curve(probabilities: np.ndarray, outcomes: np.ndarray) -> dict[str, Any]:
    if len(probabilities) != len(outcomes):
        raise ValueError("probabilities and outcomes have different lengths")
    bins: list[dict[str, float | int]] = []
    weighted_error = 0.0
    for lower, upper in zip(_BIN_EDGES[:-1], _BIN_EDGES[1:], strict=True):
        if upper == 1.0:
            mask = (probabilities >= lower) & (probabilities <= upper)
        else:
            mask = (probabilities >= lower) & (probabilities < upper)
        count = int(mask.sum())
        if count == 0:
            bins.append(
                {
                    "lower": float(lower),
                    "upper": float(upper),
                    "count": 0,
                    "mean_predicted": None,
                    "observed_frequency": None,
                }
            )
            continue
        mean_predicted = float(probabilities[mask].mean())
        observed = float(outcomes[mask].mean())
        weighted_error += count * abs(observed - mean_predicted)
        bins.append(
            {
                "lower": float(lower),
                "upper": float(upper),
                "count": count,
                "mean_predicted": mean_predicted,
                "observed_frequency": observed,
            }
        )
    total = len(probabilities)
    return {
        "bins": bins,
        "expected_calibration_error": 0.0 if total == 0 else float(weighted_error / total),
        "matches": int(total),
    }


def calibration_report(predictions: list[MatchPrediction], results: pd.Series) -> dict[str, Any]:
    """Home, draw, and away reliability. The input probabilities are not refit."""
    if len(predictions) != len(results):
        raise ValueError("predictions and results have different lengths")
    labels = results.astype(str).to_numpy()
    report: dict[str, Any] = {"method": "fixed equal-width bins", "fitted_on_evaluation_rows": False}
    for index, label in enumerate(OUTCOME_LABELS):
        probabilities = np.asarray([item.probabilities.as_array()[index] for item in predictions], dtype=float)
        outcomes = (labels == label).astype(float)
        report[label] = reliability_curve(probabilities, outcomes)
    return report


def reliability_svg(curve: dict[str, Any], *, title: str) -> str:
    """A small reliability diagram. The diagonal is perfect calibration."""
    width, height, pad = 320, 320, 36
    plot = width - 2 * pad

    def point(x: float, y: float) -> tuple[float, float]:
        return pad + x * plot, height - pad - y * plot

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">',
        '<rect width="100%" height="100%" fill="#ffffff"/>',
        f'<text x="{width / 2}" y="20" text-anchor="middle" font-family="sans-serif" font-size="14">{_escape(title)}</text>',
    ]
    start = point(0, 0)
    end = point(1, 1)
    parts.append(
        f'<line x1="{start[0]:.1f}" y1="{start[1]:.1f}" x2="{end[0]:.1f}" y2="{end[1]:.1f}" stroke="#b0b0b0" stroke-dasharray="4 4"/>'
    )
    dots: list[str] = []
    for item in curve["bins"]:
        if not item["count"]:
            continue
        x, y = point(float(item["mean_predicted"]), float(item["observed_frequency"]))
        radius = 3 + 7 * (item["count"] / curve["matches"])
        dots.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{radius:.1f}" fill="#1f4e79"/>')
    parts.extend(dots)
    parts.append(
        f'<text x="{width / 2}" y="{height - 8}" text-anchor="middle" font-family="sans-serif" font-size="11">predicted probability</text>'
    )
    parts.append("</svg>")
    return "".join(parts)


def _escape(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
