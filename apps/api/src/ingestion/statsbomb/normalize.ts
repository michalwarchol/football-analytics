import { blankToNull, checksumPayload, issue, readGoals } from "../quality.js";
import type { NormalizedDataset, NormalizedMatch, ValidationIssue } from "../types.js";

export interface StatsBombImportInput {
  competitions?: unknown[];
  matches?: unknown[];
  fetchedAt?: string;
}

export function normalizeStatsBomb(input: StatsBombImportInput): NormalizedDataset[] {
  const fetchedAt = input.fetchedAt ?? new Date().toISOString();
  const datasets = new Map<string, NormalizedDataset>();

  for (const entry of input.competitions ?? []) {
    const competition = asRecord(entry);
    if (!competition) {
      continue;
    }
    const dataset = ensureDataset(datasets, competition, fetchedAt);
    if (!dataset) {
      continue;
    }
  }

  const issuesByKey = new Map<string, ValidationIssue[]>();

  for (const entry of input.matches ?? []) {
    const record = asRecord(entry);
    if (!record) {
      continue;
    }
    const competition = asRecord(record.competition);
    const season = asRecord(record.season);
    if (!competition || !season) {
      continue;
    }
    const dataset = ensureDataset(datasets, { ...competition, ...seasonRecord(season) }, fetchedAt);
    if (!dataset) {
      continue;
    }
    const key = datasetKey(dataset);
    const issues = issuesByKey.get(key) ?? [];
    issuesByKey.set(key, issues);
    const normalized = normalizeStatsBombMatch(record, fetchedAt, issues);
    if (!normalized) {
      dataset.rejectedRecords += 1;
      continue;
    }
    const duplicate = dataset.matches.some((match) => match.externalId === normalized.match.externalId);
    if (duplicate) {
      dataset.rejectedRecords += 1;
      issues.push(issue("duplicate_match", "Duplicate StatsBomb match id", normalized.match.externalId));
      continue;
    }
    rememberTeam(dataset, normalized.home);
    rememberTeam(dataset, normalized.away);
    dataset.matches.push(normalized.match);
  }

  for (const dataset of datasets.values()) {
    const key = datasetKey(dataset);
    dataset.issues.push(...(issuesByKey.get(key) ?? []));
    const kickoffs = dataset.matches.map((match) => Date.parse(match.kickoffTime));
    if (!dataset.season.startDate && kickoffs.length > 0) {
      dataset.season.startDate = new Date(Math.min(...kickoffs)).toISOString();
    }
    if (!dataset.season.endDate && kickoffs.length > 0) {
      dataset.season.endDate = new Date(Math.max(...kickoffs)).toISOString();
    }
  }

  return [...datasets.values()];
}

function normalizeStatsBombMatch(
  record: Record<string, unknown>,
  fetchedAt: string,
  issues: ValidationIssue[],
): {
  match: NormalizedMatch;
  home: { externalId: string; name: string; country: string | null };
  away: { externalId: string; name: string; country: string | null };
} | null {
  const externalId = record.match_id === undefined || record.match_id === null ? undefined : String(record.match_id);
  if (!externalId) {
    issues.push(issue("missing_field", "match_id is missing", undefined, "match_id"));
    return null;
  }
  const home = asRecord(record.home_team);
  const away = asRecord(record.away_team);
  const homeId = home?.home_team_id;
  const awayId = away?.away_team_id;
  const homeName = blankToNull(home?.home_team_name);
  const awayName = blankToNull(away?.away_team_name);
  if (!home || !away) {
    issues.push(issue("missing_team", "Home and away team objects are required", externalId));
    return null;
  }
  if (homeId === undefined || homeId === null || awayId === undefined || awayId === null || !homeName || !awayName) {
    issues.push(issue("missing_team", "Home and away team id and name are required", externalId));
    return null;
  }
  if (String(homeId) === String(awayId)) {
    issues.push(issue("invalid_record", "Home and away team ids are the same", externalId));
    return null;
  }
  const kickoff = statsBombKickoff(record.match_date, record.kick_off);
  if (!kickoff) {
    issues.push(issue("invalid_kickoff", "match_date is missing or invalid", externalId, "match_date"));
    return null;
  }
  const homeGoals = readGoals(record.home_score);
  const awayGoals = readGoals(record.away_score);
  if (homeGoals === "invalid" || awayGoals === "invalid") {
    issues.push(issue("invalid_result", "Scores must be missing or non-negative integers", externalId));
    return null;
  }
  const stadium = asRecord(record.stadium);
  const sourceUpdatedAt = parseTimestamp(record.last_updated);
  const status = homeGoals !== null && awayGoals !== null ? "FINISHED" : "UNKNOWN";
  return {
    home: { externalId: String(homeId), name: homeName, country: countryName(home.country) },
    away: { externalId: String(awayId), name: awayName, country: countryName(away.country) },
    match: {
      externalId,
      homeTeamExternalId: String(homeId),
      awayTeamExternalId: String(awayId),
      kickoffTime: kickoff.instant,
      kickoffPrecision: kickoff.precision,
      status,
      homeGoals,
      awayGoals,
      venue: blankToNull(stadium?.name),
      round: record.match_week === undefined || record.match_week === null ? null : String(record.match_week),
      statistics: [],
      odds: [],
      snapshots: [],
      raw: {
        category: "MATCH",
        externalId,
        payload: record,
        fetchedAt,
        sourceUpdatedAt,
        checksum: checksumPayload(record),
      },
    },
  };
}

function statsBombKickoff(
  dateValue: unknown,
  kickOff: unknown,
): { instant: string; precision: "DATE_ONLY" | "CLOCK_WITHOUT_ZONE" } | null {
  const date = blankToNull(dateValue);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return null;
  }
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  const clock = blankToNull(kickOff);
  if (!clock) {
    return { instant: `${date}T00:00:00.000Z`, precision: "DATE_ONLY" };
  }
  const match = /^(\d{2}):(\d{2}):(\d{2})/.exec(clock);
  if (!match) {
    return { instant: `${date}T00:00:00.000Z`, precision: "DATE_ONLY" };
  }
  return {
    instant: `${date}T${match[1]}:${match[2]}:${match[3]}.000Z`,
    precision: "CLOCK_WITHOUT_ZONE",
  };
}

function ensureDataset(
  datasets: Map<string, NormalizedDataset>,
  record: Record<string, unknown>,
  fetchedAt: string,
): NormalizedDataset | null {
  const competitionId = record.competition_id;
  const seasonId = record.season_id;
  const competitionName = blankToNull(record.competition_name);
  const seasonName = blankToNull(record.season_name);
  const country = blankToNull(record.country_name) ?? "Unknown";
  if (competitionId === undefined || competitionId === null || !competitionName || seasonId === undefined || seasonId === null || !seasonName) {
    return null;
  }
  const competitionExternalId = String(competitionId);
  const seasonExternalId = `${competitionExternalId}:${String(seasonId)}`;
  const key = `${competitionExternalId}:${seasonExternalId}`;
  const existing = datasets.get(key);
  if (existing) {
    return existing;
  }
  const international = record.competition_international === true;
  const dataset: NormalizedDataset = {
    source: {
      identifier: "statsbomb",
      name: "StatsBomb Open Data",
      description:
        "StatsBomb Open Data. Credit StatsBomb when publishing analysis. Event files are not imported.",
    },
    competition: {
      externalId: competitionExternalId,
      name: competitionName,
      country,
      type: international ? "INTERNATIONAL" : "LEAGUE",
    },
    season: {
      externalId: seasonExternalId,
      name: seasonName,
      startDate: null,
      endDate: null,
    },
    teams: [],
    matches: [],
    issues: [],
    rejectedRecords: 0,
  };
  void fetchedAt;
  void seasonExternalId;
  datasets.set(key, dataset);
  return dataset;
}

function rememberTeam(
  dataset: NormalizedDataset,
  team: { externalId: string; name: string; country: string | null },
): void {
  if (dataset.teams.some((existing) => existing.externalId === team.externalId)) {
    return;
  }
  dataset.teams.push({
    externalId: team.externalId,
    name: team.name,
    shortName: null,
    country: team.country,
    foundedYear: null,
  });
}

function seasonRecord(season: Record<string, unknown>): Record<string, unknown> {
  return season;
}

function countryName(value: unknown): string | null {
  const record = asRecord(value);
  return blankToNull(record?.name);
}

function parseTimestamp(value: unknown): string | null {
  const text = blankToNull(value);
  if (!text) {
    return null;
  }
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/.test(text);
  const parsed = Date.parse(hasZone ? text : `${text}Z`);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function datasetKey(dataset: NormalizedDataset): string {
  return `${dataset.competition.externalId}:${dataset.season.externalId}`;
}
