"""Quality metrics for a generated training dataset."""

from collections import Counter
from collections.abc import Sequence

import pandas as pd

from football_analytics_ml.features.registry import FEATURE_NAMES


def missing_value_summary(frame: pd.DataFrame) -> dict[str, dict[str, float | int | None]]:
    rows = len(frame)
    summary: dict[str, dict[str, float | int | None]] = {}
    for name in FEATURE_NAMES:
        missing = int(frame[name].isna().sum()) if rows and name in frame.columns else 0
        present = rows - missing
        summary[name] = {
            "missing": missing,
            "present": present,
            "completeness": (present / rows) if rows else None,
        }
    return summary


def median(values: Sequence[int]) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    middle = len(ordered) // 2
    if len(ordered) % 2 == 1:
        return float(ordered[middle])
    return (ordered[middle - 1] + ordered[middle]) / 2.0


def format_quality_summary(quality: dict[str, object], metadata: dict[str, object]) -> str:
    """Concise CLI report. The JSON file keeps the match-level detail."""
    reasons = quality.get("exclusion_reasons", {})
    reason_lines = [f"  {reason}: {count}" for reason, count in sorted(reasons.items())] or ["  none"]
    coverage = quality.get("feature_coverage", {})
    incomplete = [
        (name, coverage[name])
        for name in FEATURE_NAMES
        if isinstance(coverage.get(name), (int, float)) and coverage[name] < 1
    ]
    incomplete.sort(key=lambda item: (item[1], item[0]))
    shown = incomplete[:12]
    hidden = len(incomplete) - len(shown)
    missing_lines = [f"  {name}: {value:.1%} complete" for name, value in shown] or ["  all exported features are complete"]
    if hidden:
        missing_lines.append(f"  {hidden} more features are below 100%; the JSON report lists every column.")
    checks = quality.get("temporal_validation", {})
    check_rows = checks.get("checks", []) if isinstance(checks, dict) else []
    failed = [row["name"] for row in check_rows if isinstance(row, dict) and not row.get("passed")]
    warnings = quality.get("warnings", [])
    date_range = quality.get("date_range", {})
    lines = [
        "Dataset build",
        f"Dataset version: {metadata.get('dataset_version')}",
        f"Feature schema version: {metadata.get('feature_schema_version')}",
        f"Source matches: {quality.get('total_source_matches')}",
        f"Eligible matches: {quality.get('eligible_matches')}",
        f"Excluded matches: {quality.get('excluded_matches')}",
        f"History-only matches: {quality.get('history_only_matches')}",
        f"Generated records: {quality.get('generated_records')}",
        f"Feature columns: {quality.get('feature_count')}",
        f"Date range: {_range_text(date_range)}",
        f"Source fingerprint: {metadata.get('source_fingerprint')}",
        "Exclusion reasons:",
        *reason_lines,
        f"Least complete features ({len(incomplete)} below 100%):",
        *missing_lines,
        f"Temporal validation: {'passed' if isinstance(checks, dict) and checks.get('passed') else 'failed'}",
    ]
    if failed:
        lines.append("Failed checks: " + ", ".join(str(name) for name in failed))
    if isinstance(warnings, list) and warnings:
        lines.append("Warnings:")
        lines.extend(f"  {warning}" for warning in warnings)
    counts_ok = quality.get("source_tables_unchanged")
    if counts_ok is not None:
        lines.append(f"Source tables unchanged: {counts_ok}")
    return "\n".join(lines)


def _range_text(date_range: object) -> str:
    if not isinstance(date_range, dict):
        return "n/a"
    start = date_range.get("start")
    end = date_range.get("end")
    if start is None or end is None:
        return "n/a"
    return f"{start} to {end}"


def reason_counts(reasons: Sequence[str]) -> dict[str, int]:
    return dict(sorted(Counter(reasons).items()))
