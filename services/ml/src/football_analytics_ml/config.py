"""Configuration for point-in-time dataset construction.

Elo parameters are defaults, not values fitted on the full history. A later
training phase must choose them from training rows only.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class DatasetConfig:
    """Controls cutoff, availability assumptions, and rating defaults."""

    cutoff_hours: float = 24.0
    result_availability_delay_hours: float = 3.0
    statistics_provider: str = "footystats"
    elo_initial_rating: float = 1500.0
    elo_k_factor: float = 20.0
    elo_home_advantage: float = 100.0
    elo_offseason_regression: float = 0.0
    form_weighting: str = "linear_recency"
    competition_scope: frozenset[str] = frozenset()
    export_season_names: frozenset[str] | None = None
    published_ppg_key: str = "preMatchOverallPpg"

    def validated(self) -> "DatasetConfig":
        if self.cutoff_hours < 0:
            raise ValueError("cutoff_hours must be zero or positive")
        if self.result_availability_delay_hours < 0:
            raise ValueError("result_availability_delay_hours must be zero or positive")
        if self.elo_k_factor <= 0:
            raise ValueError("elo_k_factor must be positive")
        if not 0 <= self.elo_offseason_regression <= 1:
            raise ValueError("elo_offseason_regression must be between 0 and 1")
        if self.form_weighting not in {"linear_recency", "uniform"}:
            raise ValueError("form_weighting must be 'linear_recency' or 'uniform'")
        if not self.competition_scope:
            raise ValueError("competition_scope must contain at least one competition id")
        if not self.statistics_provider.strip():
            raise ValueError("statistics_provider is required")
        return self
