export type FieldVerification = "DOCUMENTED" | "UNVERIFIED";
export type FieldCoverage = "DOCUMENTED_NOT_EMPIRICALLY_CHECKED" | "NOT_IN_REVIEWED_DOCUMENTATION";

export interface PlayerFieldDefinition {
  providerField: string;
  normalizedColumn: string | null;
  dataType: string;
  meaning: string;
  unit: string;
  cumulative: boolean;
  matchSpecific: boolean;
  availableBeforeKickoff: "NO" | "UNKNOWN";
  publicationTimeKnown: false;
  safeForHistoricalPointInTime: false;
  missingValue: "null";
  verification: FieldVerification;
  coverage: FieldCoverage;
  includeStats: boolean;
}

const season = (
  providerField: string,
  normalizedColumn: string | null,
  dataType: string,
  meaning: string,
  unit: string,
  includeStats = false,
): PlayerFieldDefinition => ({
  providerField,
  normalizedColumn,
  dataType,
  meaning,
  unit,
  cumulative: true,
  matchSpecific: false,
  availableBeforeKickoff: "UNKNOWN",
  publicationTimeKnown: false,
  safeForHistoricalPointInTime: false,
  missingValue: "null",
  verification: "DOCUMENTED",
  coverage: "DOCUMENTED_NOT_EMPIRICALLY_CHECKED",
  includeStats,
});

/** Fields copied from the reviewed FootyStats player documentation. Ambiguous fields stay out of normalized columns. */
export const PLAYER_FIELD_CATALOG: PlayerFieldDefinition[] = [
  season("id", null, "integer", "Provider player id. This is the identity key, not the name.", "identifier"),
  season("full_name", "Player.name", "string", "Player full name supplied by the provider.", "text"),
  season("known_as", null, "string", "Alternate provider name. It is not an identity key.", "text"),
  season("nationality", "Player.nationality", "string", "Nationality text.", "text"),
  season("birthday", "Player.dateOfBirth", "unix_seconds", "Date of birth. Zero and negative values stay null.", "date"),
  season("position", "Player.position", "string", "Current playing position text.", "text"),
  season("club_team_id", "PlayerTeamMembership.externalTeamId", "integer", "Primary club id for the season record.", "team_id"),
  season("club_team_2_id", "PlayerTeamMembership.externalTeamId", "integer", "Second club id. The documentation says -1 means no loan.", "team_id"),
  season("competition_id", null, "integer", "Season id on the player record, not a separate competition id.", "season_id"),
  season("appearances_overall", "PlayerSeasonStatistics.appearances", "integer", "Matches the player appeared in this season.", "matches"),
  season("minutes_played_overall", "PlayerSeasonStatistics.minutesPlayed", "integer", "Minutes played this season.", "minutes"),
  season("minutes_played_home", "PlayerSeasonStatistics.minutesHome", "integer", "Home minutes this season.", "minutes"),
  season("minutes_played_away", "PlayerSeasonStatistics.minutesAway", "integer", "Away minutes this season.", "minutes"),
  season("goals_overall", "PlayerSeasonStatistics.goals", "integer", "Goals scored this season.", "goals"),
  season("assists_overall", "PlayerSeasonStatistics.assists", "integer", "Assists this season.", "assists"),
  season("yellow_cards_overall", "PlayerSeasonStatistics.yellowCards", "integer", "Yellow cards this season.", "cards"),
  season("red_cards_overall", "PlayerSeasonStatistics.redCards", "integer", "Red cards this season.", "cards"),
  season("clean_sheets_overall", "PlayerSeasonStatistics.cleanSheets", "integer", "Clean sheets in matches the player appeared in.", "matches"),
  season("conceded_overall", "PlayerSeasonStatistics.goalsConceded", "integer", "Goals conceded while the player was on the pitch.", "goals"),
  season("last_match_timestamp", "PlayerSeasonStatistics.lastMatchAt", "unix_seconds", "Kickoff time of the last recorded match in the response.", "instant"),
  season("detailed.games_started", "PlayerSeasonStatistics.starts", "integer", "Matches started.", "matches", true),
  season("detailed.games_subbed_in", "PlayerSeasonStatistics.substitutionsOn", "integer", "Matches entered as a substitute.", "matches", true),
  season("detailed.games_subbed_out", "PlayerSeasonStatistics.substitutionsOff", "integer", "Matches left by substitution.", "matches", true),
  season("detailed.key_passes_total_overall", "PlayerSeasonStatistics.keyPasses", "integer", "Key passes during the season.", "passes", true),
  season("detailed.tackles_total_overall", "PlayerSeasonStatistics.tackles", "integer", "Tackles during the season.", "tackles", true),
  season("detailed.blocks_total_overall", "PlayerSeasonStatistics.blocks", "integer", "Blocks by the player during the season.", "blocks", true),
  season("detailed.clearances_total_overall", "PlayerSeasonStatistics.clearances", "integer", "Clearances by the player during the season.", "clearances", true),
  season("detailed.saves_total_overall", "PlayerSeasonStatistics.saves", "integer", "Saves by the player during the season.", "saves", true),
  season("detailed.xa_total_overall", "PlayerSeasonStatistics.expectedAssists", "decimal", "Total expected assists attributed to the player.", "expected_assists", true),
  season("goals_involved_per_90_overall", null, "decimal", "Goals plus assists per 90 minutes. Stored only in the raw payload.", "per_90"),
];

export const UNVERIFIED_PLAYER_FIELDS = [
  {
    providerField: "detailed.xg_per_game_overall",
    reason: "The reviewed text says expected goals per game for the player's team. It is not mapped to a player xG column.",
  },
  {
    providerField: "detailed.xg_total_overall",
    reason: "A total player xG field name was not confirmed in the offline documentation extract. The column stays null.",
  },
  {
    providerField: "detailed.interceptions_total_overall",
    reason: "The reviewed text describes the player's team. It is not mapped to PlayerSeasonStatistics.interceptions.",
  },
  {
    providerField: "detailed.save_percentage_overall",
    reason: "The reviewed text says the player's team. It is not mapped to savePercentage.",
  },
  {
    providerField: "goals_prevented",
    reason: "No goalkeeper goals-prevented field was found in the reviewed documentation.",
  },
  {
    providerField: "detailed.shots_per_game_overall",
    reason: "This is a rate, and the surrounding text also describes team shots. It is not stored as a shot count.",
  },
  {
    providerField: "injury",
    reason: "No FootyStats injury or suspension endpoint was identified in the reviewed documentation.",
  },
  {
    providerField: "lineups",
    reason: "Match details document a lineups parameter. The response object shape and the endpoint path were not confirmed offline.",
  },
] as const;

export const LEAGUE_PLAYERS_PAGE_SIZE = 200;
export const TARGET_LEAGUES = [
  { name: "Premier League", country: "England" },
  { name: "La Liga", country: "Spain" },
  { name: "Serie A", country: "Italy" },
  { name: "Bundesliga", country: "Germany" },
  { name: "Ligue 1", country: "France" },
] as const;

export const HISTORICAL_SEASON_START = "2016/2017";
export const HISTORICAL_SEASON_END = "2025/2026";
