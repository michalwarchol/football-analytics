"""Exclusion and duplicate classifications.

Cup replays that share a season and the two clubs are different matches when
their provider fixture keys differ. They are not reported as duplicates.
"""

from __future__ import annotations


def classify_exclusion(reason: str, status: str) -> tuple[str, str]:
    """Return ``(classification, explanation)``.

    Classifications are ``Expected``, ``Data quality issue``, ``Unsupported``,
    and ``Unexpected``.
    """
    if reason == "not_finished":
        if status == "FINISHED":
            return (
                "Data quality issue",
                "The match status is FINISHED, but the label rule still rejected it.",
            )
        return (
            "Expected",
            f"Status {status} is not a completed result, so the match is not a training label.",
        )
    if reason == "unverified_kickoff":
        return (
            "Expected",
            "Kickoff precision is not INSTANT, so the timestamp cannot be a prediction cutoff.",
        )
    if reason == "missing_result":
        return ("Data quality issue", "The match is otherwise eligible but has no score.")
    if reason == "invalid_score":
        return ("Data quality issue", "A goal count is negative.")
    if reason == "same_team":
        return ("Data quality issue", "Home and away team identifiers are the same.")
    if reason == "naive_kickoff":
        return ("Data quality issue", "The kickoff timestamp has no timezone.")
    if reason == "duplicate_match_id":
        return ("Data quality issue", "The same match id appears more than once in the extract.")
    if reason == "outside_competition_scope":
        return ("Expected", "The competition is outside the configured league target scope.")
    if reason == "history_only":
        return ("Expected", "The season is available as history and is not in the export set.")
    if reason == "unsupported_competition":
        return ("Unsupported", "The competition is stored but is not a configured prediction target.")
    return ("Unexpected", f"No classification is defined for exclusion reason {reason!r}.")


def same_instant_group_kind(fixture_keys: list[str], statuses: list[str]) -> str:
    """Classify matches that share a team and a kickoff instant.

    Different non-empty fixture keys are replays or separate provider fixtures,
    not a duplicate row. Identical empty keys at one instant are suspicious.
    """
    keys = [key or "" for key in fixture_keys]
    if len(set(keys)) == len(keys) and all(keys):
        return "distinct_fixture_keys"
    if any(status != "FINISHED" for status in statuses):
        return "includes_unfinished"
    return "suspicious_overlap"
