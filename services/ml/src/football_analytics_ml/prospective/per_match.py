"""Per-match prospective scores. Class order is home, draw, away."""

from __future__ import annotations

import math
from typing import Any

LABELS = ("H", "D", "A")
_CLIP = 1e-15


def outcome_label(home_goals: int, away_goals: int) -> str:
    if home_goals > away_goals:
        return "H"
    if home_goals < away_goals:
        return "A"
    return "D"


def argmax_label(home: float, draw: float, away: float) -> str:
    values = (home, draw, away)
    return LABELS[max(range(3), key=lambda index: (values[index], -index))]


def score_prediction(home: float, draw: float, away: float, label: str) -> dict[str, Any]:
    """Log loss and multiclass Brier score for one fixture.

    The clip matches the aggregate metric: probabilities inside (1e-15, 1]
    are unchanged, so the mean of these rows equals the aggregate.
    """
    if label not in LABELS:
        raise ValueError(f"outcome label must be H, D, or A, got {label}")
    raw = [float(home), float(draw), float(away)]
    if any(not math.isfinite(value) for value in raw):
        raise ValueError("probability is not finite")
    needs_clip = any(value < _CLIP or value > 1.0 for value in raw)
    working = [min(1.0, max(_CLIP, value)) for value in raw]
    if needs_clip:
        total = sum(working)
        working = [value / total for value in working]
    index = LABELS.index(label)
    brier = sum((probability - (1.0 if position == index else 0.0)) ** 2 for position, probability in enumerate(working))
    predicted = argmax_label(*raw)
    return {
        "log_loss": float(-math.log(working[index])),
        "brier_score": float(brier),
        "argmax": predicted,
        "correct": predicted == label,
        "clipped": needs_clip,
    }


def mean_metric(rows: list[dict[str, Any]], key: str) -> float | None:
    if not rows:
        return None
    return float(sum(float(row[key]) for row in rows) / len(rows))


def accuracy(rows: list[dict[str, Any]]) -> float | None:
    if not rows:
        return None
    return float(sum(1 for row in rows if row["correct"]) / len(rows))
