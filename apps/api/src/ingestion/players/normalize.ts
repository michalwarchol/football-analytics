import { createHash } from "node:crypto";

export interface PlayerSeasonNumbers {
  appearances: number | null;
  starts: number | null;
  minutesPlayed: number | null;
  minutesHome: number | null;
  minutesAway: number | null;
  substitutionsOn: number | null;
  substitutionsOff: number | null;
  goals: number | null;
  assists: number | null;
  expectedGoals: number | null;
  expectedAssists: number | null;
  shots: number | null;
  shotsOnTarget: number | null;
  keyPasses: number | null;
  tackles: number | null;
  interceptions: number | null;
  blocks: number | null;
  clearances: number | null;
  yellowCards: number | null;
  redCards: number | null;
  goalsConceded: number | null;
  cleanSheets: number | null;
  saves: number | null;
  savePercentage: number | null;
  goalsPrevented: number | null;
  additionalMetrics: Record<string, unknown> | null;
}

export interface NormalizedLeaguePlayer {
  externalPlayerId: string;
  name: string;
  nameMissing: boolean;
  dateOfBirth: string | null;
  nationality: string | null;
  position: string | null;
  clubTeamId: string | null;
  loanTeamId: string | null;
  statistics: PlayerSeasonNumbers;
  lastMatchAt: string | null;
  issues: string[];
}

export function sha256(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function normalizePlayerName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase("en")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function normalizeLeaguePlayer(input: unknown): NormalizedLeaguePlayer | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return null;
  }
  const record = input as Record<string, unknown>;
  const externalPlayerId = identifier(record.id);
  if (!externalPlayerId) {
    return null;
  }
  const issues: string[] = [];
  const providedName = text(record.full_name) ?? text(record.known_as) ?? text(record.first_name);
  const detailed = objectRecord(record.detailed);
  const statistics = emptyStatistics();
  statistics.appearances = count(record, "appearances_overall", issues);
  statistics.minutesPlayed = count(record, "minutes_played_overall", issues);
  statistics.minutesHome = count(record, "minutes_played_home", issues);
  statistics.minutesAway = count(record, "minutes_played_away", issues);
  statistics.goals = count(record, "goals_overall", issues);
  statistics.assists = count(record, "assists_overall", issues);
  statistics.yellowCards = count(record, "yellow_cards_overall", issues);
  statistics.redCards = count(record, "red_cards_overall", issues);
  statistics.cleanSheets = count(record, "clean_sheets_overall", issues);
  statistics.goalsConceded = count(record, "conceded_overall", issues);
  statistics.starts = count(detailed, "games_started", issues);
  statistics.substitutionsOn = count(detailed, "games_subbed_in", issues);
  statistics.substitutionsOff = count(detailed, "games_subbed_out", issues);
  statistics.keyPasses = count(detailed, "key_passes_total_overall", issues);
  statistics.tackles = count(detailed, "tackles_total_overall", issues);
  statistics.blocks = count(detailed, "blocks_total_overall", issues);
  statistics.clearances = count(detailed, "clearances_total_overall", issues);
  statistics.saves = count(detailed, "saves_total_overall", issues);
  statistics.expectedAssists = decimal(detailed, "xa_total_overall", issues);
  statistics.additionalMetrics = Object.keys(detailed).length > 0 ? { detailed } : null;
  return {
    externalPlayerId,
    name: providedName ?? `provider-player:${externalPlayerId}`,
    nameMissing: providedName === null,
    dateOfBirth: unixDate(record.birthday),
    nationality: text(record.nationality),
    position: text(record.position),
    clubTeamId: teamIdentifier(record.club_team_id),
    loanTeamId: teamIdentifier(record.club_team_2_id),
    statistics,
    lastMatchAt: unixInstant(record.last_match_timestamp),
    issues,
  };
}

export function duplicateNameCandidates(
  known: Array<{ externalPlayerId: string; name: string; playerId: string }>,
  name: string,
  externalPlayerId: string,
): Array<{ externalPlayerId: string; playerId: string; name: string }> {
  const normalized = normalizePlayerName(name);
  if (!normalized || name.startsWith("provider-player:")) {
    return [];
  }
  return known.filter(
    (candidate) =>
      candidate.externalPlayerId !== externalPlayerId && normalizePlayerName(candidate.name) === normalized,
  );
}

function emptyStatistics(): PlayerSeasonNumbers {
  return {
    appearances: null,
    starts: null,
    minutesPlayed: null,
    minutesHome: null,
    minutesAway: null,
    substitutionsOn: null,
    substitutionsOff: null,
    goals: null,
    assists: null,
    expectedGoals: null,
    expectedAssists: null,
    shots: null,
    shotsOnTarget: null,
    keyPasses: null,
    tackles: null,
    interceptions: null,
    blocks: null,
    clearances: null,
    yellowCards: null,
    redCards: null,
    goalsConceded: null,
    cleanSheets: null,
    saves: null,
    savePercentage: null,
    goalsPrevented: null,
    additionalMetrics: null,
  };
}

function objectRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function identifier(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return text(value);
}

function teamIdentifier(value: unknown): string | null {
  if (value === -1 || value === "-1") {
    return null;
  }
  return identifier(value);
}

function count(source: Record<string, unknown>, key: string, issues: string[]): number | null {
  if (!(key in source) || source[key] === null || source[key] === "") {
    return null;
  }
  const value = source[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issues.push(`invalid_number:${key}`);
    return null;
  }
  if (value < 0) {
    issues.push(`negative_value:${key}`);
    return null;
  }
  if (!Number.isInteger(value)) {
    issues.push(`non_integer:${key}`);
    return null;
  }
  return value;
}

function decimal(source: Record<string, unknown>, key: string, issues: string[]): number | null {
  if (!(key in source) || source[key] === null || source[key] === "") {
    return null;
  }
  const value = source[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issues.push(`invalid_number:${key}`);
    return null;
  }
  if (value < 0) {
    issues.push(`negative_value:${key}`);
    return null;
  }
  return value;
}

function unixDate(value: unknown): string | null {
  const instant = unixInstant(value);
  return instant ? instant.slice(0, 10) : null;
}

function unixInstant(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString();
}
