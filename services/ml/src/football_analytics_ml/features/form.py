"""Weighted recent form.

``home_form_last_5`` is the home team's form over its last five eligible
matches in either venue. It is not restricted to home games. Venue splits are
separate features.

The exported form value is a weighted average of points (3, 1, or 0). Wins,
draws, losses, and goal difference are returned by the rolling statistics
used alongside this score. Opponent strength is not applied in this phase.

``linear_recency`` gives the oldest match in the window weight 1 and the most
recent match weight equal to the number of available matches. Weights are
renormalized over the matches that exist. An empty window is null, not zero.
``uniform`` gives every match the same weight.
"""

from collections.abc import Sequence

from football_analytics_ml.features.history import TeamMatchView


def weighted_form(
    history: Sequence[TeamMatchView],
    window: int,
    *,
    strategy: str = "linear_recency",
) -> float | None:
    if window < 1:
        raise ValueError("window must be a positive integer")
    selected = list(history[-window:])
    if not selected:
        return None
    weights = recency_weights(len(selected), strategy)
    total_weight = sum(weights)
    return sum(weight * match.points for weight, match in zip(weights, selected, strict=True)) / total_weight


def recency_weights(count: int, strategy: str) -> list[float]:
    if count < 0:
        raise ValueError("count must be zero or positive")
    if strategy == "uniform":
        return [1.0] * count
    if strategy == "linear_recency":
        return [float(index) for index in range(1, count + 1)]
    raise ValueError(f"Unknown form weighting strategy: {strategy}")
