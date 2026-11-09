export type LineupRole = "STARTER" | "BENCH" | "UNKNOWN";
export type LineupClassification = "CONFIRMED_LINEUP" | "HISTORICAL_LINEUP" | "PREDICTED_LINEUP" | "UNKNOWN_LINEUP";

export interface ParsedAppearance {
  externalPlayerId: string;
  playerName: string | null;
  externalTeamId: string | null;
  side: "home" | "away" | "unknown";
  role: LineupRole;
  position: string | null;
  minutesPlayed: number | null;
  goals: number | null;
  assists: number | null;
  yellowCards: number | null;
  redCards: number | null;
  substitutedInMinute: number | null;
  substitutedOutMinute: number | null;
}

export interface ParsedLineup {
  classification: LineupClassification;
  publishedAt: string | null;
  appearances: ParsedAppearance[];
  issues: string[];
}

export function parseMatchLineup(
  payload: unknown,
  input: { homeTeamId?: string | null; awayTeamId?: string | null; publishedAt?: string | null; kickoff?: string | null } = {},
): ParsedLineup {
  const issues: string[] = [];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { classification: "UNKNOWN_LINEUP", publishedAt: null, appearances: [], issues: ["unrecognized_lineup_shape"] };
  }
  const record = payload as Record<string, unknown>;
  const publishedAt = input.publishedAt ?? null;
  const classification = classifyLineup(record, publishedAt, input.kickoff ?? null);
  const homeTeamId = input.homeTeamId ?? identifier(record.homeID) ?? identifier(record.home_id);
  const awayTeamId = input.awayTeamId ?? identifier(record.awayID) ?? identifier(record.away_id);
  const appearances = [
    ...readSide(record.lineups, "lineups", "STARTER", homeTeamId, awayTeamId, issues),
    ...readSide(record.bench, "bench", "BENCH", homeTeamId, awayTeamId, issues),
  ];
  if (appearances.length === 0 && issues.length === 0) {
    issues.push("no_lineup_players");
  }
  return { classification, publishedAt, appearances, issues };
}

function classifyLineup(record: Record<string, unknown>, publishedAt: string | null, kickoff: string | null): LineupClassification {
  const marker = `${text(record.lineup_status) ?? ""} ${text(record.lineup_type) ?? ""}`.toLowerCase();
  if (record.predicted_lineup === true || marker.includes("predicted")) {
    return "PREDICTED_LINEUP";
  }
  const status = (text(record.status) ?? "").toLowerCase();
  if (status === "complete" || status === "finished") {
    return "HISTORICAL_LINEUP";
  }
  if (publishedAt && kickoff) {
    const published = new Date(publishedAt);
    const starts = new Date(kickoff);
    if (!Number.isNaN(published.getTime()) && !Number.isNaN(starts.getTime()) && published.getTime() < starts.getTime()) {
      return "CONFIRMED_LINEUP";
    }
  }
  return "UNKNOWN_LINEUP";
}

function readSide(
  value: unknown,
  label: string,
  role: LineupRole,
  homeTeamId: string | null,
  awayTeamId: string | null,
  issues: string[],
): ParsedAppearance[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => readPlayer(item, role, null, null, issues));
  }
  if (typeof value !== "object") {
    issues.push(`unrecognized_${label}_shape`);
    return [];
  }
  const record = value as Record<string, unknown>;
  const groups: Array<[string, string | null, "home" | "away"]> = [
    ["team_a", homeTeamId, "home"],
    ["home", homeTeamId, "home"],
    ["team_b", awayTeamId, "away"],
    ["away", awayTeamId, "away"],
  ];
  const seen = new Set<string>();
  const rows: ParsedAppearance[] = [];
  for (const [key, teamId, side] of groups) {
    if (!(key in record) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const list = record[key];
    if (!Array.isArray(list)) {
      issues.push(`unrecognized_${label}_${key}`);
      continue;
    }
    for (const item of list) {
      rows.push(...readPlayer(item, role, teamId, side, issues));
    }
  }
  if (rows.length === 0 && !("team_a" in record) && !("home" in record) && !("team_b" in record) && !("away" in record)) {
    issues.push(`unrecognized_${label}_shape`);
  }
  return rows;
}

function readPlayer(
  value: unknown,
  role: LineupRole,
  externalTeamId: string | null,
  side: "home" | "away" | null,
  issues: string[],
): ParsedAppearance[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    issues.push("unrecognized_player_shape");
    return [];
  }
  const record = value as Record<string, unknown>;
  const externalPlayerId = identifier(record.player_id) ?? identifier(record.id);
  if (!externalPlayerId) {
    issues.push("missing_player_id");
    return [];
  }
  return [
    {
      externalPlayerId,
      playerName: text(record.full_name) ?? text(record.name),
      externalTeamId: identifier(record.team_id) ?? externalTeamId,
      side: side ?? "unknown",
      role,
      position: text(record.position),
      minutesPlayed: nonNegativeInt(record.minutes_played, "minutes_played", issues),
      goals: nonNegativeInt(record.goals, "goals", issues),
      assists: nonNegativeInt(record.assists, "assists", issues),
      yellowCards: nonNegativeInt(record.yellow_cards, "yellow_cards", issues),
      redCards: nonNegativeInt(record.red_cards, "red_cards", issues),
      substitutedInMinute: nonNegativeInt(record.sub_in_minute ?? record.substituted_in, "substituted_in", issues),
      substitutedOutMinute: nonNegativeInt(record.sub_out_minute ?? record.substituted_out, "substituted_out", issues),
    },
  ];
}

function nonNegativeInt(value: unknown, key: string, issues: string[]): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    issues.push(`invalid_number:${key}`);
    return null;
  }
  if (value < 0) {
    issues.push(`negative_value:${key}`);
    return null;
  }
  return value;
}

function identifier(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function text(value: unknown): string | null {
  return identifier(typeof value === "number" ? null : value);
}
