"""Coupe de France current-season availability.

This reads a discovery manifest that is already on disk. It does not call
FootyStats and it does not invent a provider season id.
"""

from __future__ import annotations

from typing import Any

COMPETITION_NAME = "Coupe de France"


def investigate_coupe_de_france(
    *,
    catalog: dict[str, Any] | None,
    cup_manifest: dict[str, Any] | None,
    season: str,
    selected_in_current_config: bool,
) -> dict[str, Any]:
    """Explain why the competition is or is not in the current sync."""
    catalog_entry = _catalog_entry(catalog)
    if cup_manifest is None:
        return _result(
            availability="UNKNOWN",
            reason="The current cup discovery manifest is not on disk. No provider season id was invented.",
            catalog_entry=catalog_entry,
            season=season,
            selected_in_current_config=selected_in_current_config,
            provider_season_id=None,
        )
    competitions = cup_manifest.get("competitions")
    matches = []
    if isinstance(competitions, list):
        matches = [row for row in competitions if isinstance(row, dict) and _names(row) & {COMPETITION_NAME}]
    if not matches:
        return _result(
            availability="UNKNOWN",
            reason="Coupe de France is not in the current cup discovery manifest. No provider season id was invented.",
            catalog_entry=catalog_entry,
            season=season,
            selected_in_current_config=selected_in_current_config,
            provider_season_id=None,
        )
    if len(matches) > 1 or any(row.get("availability") == "AMBIGUOUS" for row in matches):
        return _result(
            availability="UNKNOWN",
            reason="More than one discovery row matches Coupe de France. No season id was selected.",
            catalog_entry=catalog_entry,
            season=season,
            selected_in_current_config=selected_in_current_config,
            provider_season_id=None,
        )
    competition = matches[0]
    if competition.get("availability") != "MATCHED" or not competition.get("competitionExternalId"):
        return _result(
            availability="UNAVAILABLE",
            reason=str(competition.get("availability") or "The competition was not matched to a provider row."),
            catalog_entry=catalog_entry,
            season=season,
            selected_in_current_config=selected_in_current_config,
            provider_season_id=None,
            provider_name=competition.get("name"),
        )
    seasons = competition.get("seasons") if isinstance(competition.get("seasons"), list) else []
    season_row = next((row for row in seasons if isinstance(row, dict) and row.get("name") == season), None)
    if season_row is None:
        return _result(
            availability="UNAVAILABLE",
            reason=f"{season} is not in the Coupe de France discovery row. No season id was invented.",
            catalog_entry=catalog_entry,
            season=season,
            selected_in_current_config=selected_in_current_config,
            provider_season_id=None,
            provider_name=competition.get("name"),
        )
    provider_season_id = season_row.get("providerSeasonId")
    if season_row.get("availability") == "AVAILABLE" and provider_season_id:
        return _result(
            availability="AVAILABLE",
            reason="The current-season provider id is already present in the discovery manifest.",
            catalog_entry=catalog_entry,
            season=season,
            selected_in_current_config=selected_in_current_config,
            provider_season_id=str(provider_season_id),
            provider_name=competition.get("name"),
        )
    reason = season_row.get("reason") or "The provider did not expose a season id."
    return _result(
        availability="UNAVAILABLE",
        reason=str(reason),
        catalog_entry=catalog_entry,
        season=season,
        selected_in_current_config=selected_in_current_config,
        provider_season_id=None,
        provider_name=competition.get("name"),
        manifest_season_availability=season_row.get("availability"),
    )


def _result(**fields: Any) -> dict[str, Any]:
    return {
        "competition": COMPETITION_NAME,
        "provider_called": False,
        "added_to_synchronization": False,
        "cross_competition_features_unchanged": True,
        **fields,
    }


def _catalog_entry(catalog: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(catalog, dict):
        return None
    competitions = catalog.get("competitions")
    if not isinstance(competitions, list):
        return None
    for row in competitions:
        if isinstance(row, dict) and row.get("internalName") == COMPETITION_NAME:
            return {
                "internal_name": row.get("internalName"),
                "category": row.get("category"),
                "prediction_target": row.get("predictionTarget"),
                "historical_context": row.get("historicalContext"),
                "selected_for_cup_import": row.get("selectedForCupImport"),
            }
    return None


def _names(row: dict[str, Any]) -> set[str]:
    values = [row.get("name"), row.get("internalName"), row.get("providerLeagueName")]
    aliases = row.get("nameAliases")
    if isinstance(aliases, list):
        values.extend(aliases)
    return {str(value) for value in values if value}
