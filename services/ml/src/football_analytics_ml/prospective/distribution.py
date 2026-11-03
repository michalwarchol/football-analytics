"""Training-period feature reference and prospective drift checks.

Reference rows come from the deployed model's training seasons. Later seasons,
including the prospective season, are excluded. A small prospective sample does
not produce a PSI value.
"""

from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

MIN_REFERENCE_ROWS = 50
DEFAULT_MIN_CURRENT_ROWS = 30
PSI_BINS = 10


def reference_from_frame(
    frame: pd.DataFrame,
    *,
    seasons: list[str],
    features: list[str],
    model_name: str,
    model_version: str,
    dataset_fingerprint: str | None,
) -> dict[str, Any]:
    if "season_name" not in frame.columns:
        raise ValueError("reference frame has no season_name column")
    excluded = sorted(set(frame["season_name"].astype(str)) - set(seasons))
    selected = frame.loc[frame["season_name"].astype(str).isin(seasons)].copy()
    leaked = [season for season in ("2024/2025", "2025/2026", "2026/2027") if season in seasons]
    if leaked:
        raise ValueError("reference seasons include a season outside the deployed training block: " + ", ".join(leaked))
    stats = {}
    for feature in features:
        if feature not in selected.columns:
            continue
        values = pd.to_numeric(selected[feature], errors="coerce")
        observed = values.dropna()
        count = int(len(selected))
        present = int(observed.shape[0])
        stats[feature] = {
            "sample_size": count,
            "observed": present,
            "missing_rate": None if count == 0 else float((count - present) / count),
            "mean": _finite(observed.mean()) if present else None,
            "std": _finite(observed.std(ddof=1)) if present > 1 else None,
            "median": _finite(observed.median()) if present else None,
            "q01": _quantile(observed, 0.01),
            "q05": _quantile(observed, 0.05),
            "q25": _quantile(observed, 0.25),
            "q75": _quantile(observed, 0.75),
            "q95": _quantile(observed, 0.95),
            "q99": _quantile(observed, 0.99),
        }
    return {
        "kind": "feature_reference",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "model_name": model_name,
        "model_version": model_version,
        "training_seasons": list(seasons),
        "excluded_seasons_present_in_source": excluded,
        "dataset_fingerprint": dataset_fingerprint,
        "reference_rows": int(len(selected)),
        "features": stats,
        "notes": [
            "Statistics use only the training seasons stored with this model version.",
            "Missing values stay missing. They are not filled with zero.",
            "Prospective rows are not part of this reference.",
        ],
    }


def compare_to_reference(
    reference: dict[str, Any],
    current_rows: list[dict[str, Any]],
    *,
    min_current_rows: int = DEFAULT_MIN_CURRENT_ROWS,
) -> dict[str, Any]:
    features: dict[str, Any] = reference.get("features", {})
    current = pd.DataFrame(current_rows)
    sample = int(len(current))
    checks = []
    schema_missing = []
    for name, stats in features.items():
        if name not in current.columns:
            schema_missing.append(name)
            continue
        values = pd.to_numeric(current[name], errors="coerce")
        present = values.dropna()
        missing_rate = None if sample == 0 else float(values.isna().mean())
        implausible = _implausible(present, stats)
        psi = None
        status = "insufficient_sample"
        if sample >= min_current_rows and int(stats.get("observed") or 0) >= MIN_REFERENCE_ROWS:
            psi = _psi(present.to_numpy(dtype=float), stats)
            status = "possible_drift" if psi is not None and psi >= 0.25 else "within_reference"
        if implausible and status == "insufficient_sample":
            status = "investigate"
        elif implausible and status == "within_reference":
            status = "investigate"
        checks.append(
            {
                "feature": name,
                "status": status,
                "current_sample": sample,
                "current_observed": int(present.shape[0]),
                "current_missing_rate": missing_rate,
                "reference_missing_rate": stats.get("missing_rate"),
                "psi": psi,
                "implausible_count": implausible,
            }
        )
    compared = bool(features) and sample > 0
    if not compared:
        reason = "No reference features or no prospective feature snapshots."
    elif sample < min_current_rows:
        reason = (
            f"Prospective sample has {sample} rows. Distribution distance is not calculated below {min_current_rows} rows."
        )
    else:
        reason = "Quantile reference and population stability index were calculated."
    validation_errors = [name for name in schema_missing]
    return {
        "compared": compared,
        "sample_size": sample,
        "min_current_rows": min_current_rows,
        "reason": reason,
        "schema_missing": schema_missing,
        "validation_error_count": len(validation_errors),
        "insufficient_sample": sample < min_current_rows,
        "possible_drift": [row["feature"] for row in checks if row["status"] == "possible_drift"],
        "investigate": [row["feature"] for row in checks if row["implausible_count"]],
        "features": checks,
        "automatic_rejection": False,
        "note": "An unusual feature value is flagged for investigation. It does not by itself reject a forecast.",
    }


def write_reference(reference: dict[str, Any], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(reference, indent=2) + "\n", encoding="utf-8")


def load_reference(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _quantile(values: pd.Series, quantile: float) -> float | None:
    if values.empty:
        return None
    return _finite(float(values.quantile(quantile)))


def _finite(value: object) -> float | None:
    try:
        number = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number):
        return None
    return number


def _implausible(values: pd.Series, stats: dict[str, Any]) -> int:
    if values.empty:
        return 0
    low = stats.get("q01")
    high = stats.get("q99")
    scale = stats.get("std")
    if low is None or high is None:
        return int((~np.isfinite(values.to_numpy(dtype=float))).sum())
    margin = 0.0 if scale is None else 3.0 * float(scale)
    array = values.to_numpy(dtype=float)
    flags = (~np.isfinite(array)) | (array < float(low) - margin) | (array > float(high) + margin)
    return int(flags.sum())


def _psi(current: np.ndarray, stats: dict[str, Any]) -> float | None:
    edges = [stats.get(key) for key in ("q01", "q05", "q25", "median", "q75", "q95", "q99")]
    cleaned = [float(edge) for edge in edges if isinstance(edge, (int, float)) and math.isfinite(float(edge))]
    if len(set(cleaned)) < 3 or current.size == 0:
        return None
    bounds = np.unique(np.asarray(cleaned, dtype=float))
    if bounds.size < 3:
        return None
    # Reference quantiles imply roughly known mass. Use an equal-mass approximation.
    expected = np.full(bounds.size - 1, 1.0 / (bounds.size - 1))
    counts, _ = np.histogram(current[np.isfinite(current)], bins=bounds)
    if int(counts.sum()) == 0:
        return None
    actual = counts / counts.sum()
    expected = np.clip(expected, 1e-6, None)
    actual = np.clip(actual, 1e-6, None)
    expected = expected / expected.sum()
    actual = actual / actual.sum()
    return float(np.sum((actual - expected) * np.log(actual / expected)))
