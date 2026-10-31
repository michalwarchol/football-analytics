import { parse } from "csv-parse/sync";
import { createHash } from "node:crypto";
import { blankToNull, checksumPayload, issue, readGoals } from "../quality.js";
import type { CompetitionRef, NormalizedDataset, NormalizedMatch, SeasonRef, ValidationIssue } from "../types.js";

export interface CsvColumnMapping {
  date: string;
  homeTeam: string;
  awayTeam: string;
  homeGoals?: string;
  awayGoals?: string;
  time?: string;
  round?: string;
  venue?: string;
}

export interface CsvNormalizeOptions {
  csvText: string;
  mapping: CsvColumnMapping;
  competition: CompetitionRef;
  season: SeasonRef;
  dateOrder: "DMY" | "MDY" | "YMD";
  source: {
    identifier: string;
    name: string;
    description?: string;
  };
  fetchedAt?: string;
}

export function normalizeMatchCsv(options: CsvNormalizeOptions): NormalizedDataset {
  let rows: Record<string, string>[];
  try {
    rows = parse(options.csvText, {
      columns: true,
      skip_empty_lines: true,
      bom: true,
      relax_column_count: true,
      trim: true,
    }) as Record<string, string>[];
  } catch (error) {
    const message = error instanceof Error ? error.message : "CSV parse failed";
    return emptyDataset(options, [issue("invalid_record", message)], 1);
  }

  const issues: ValidationIssue[] = [];
  const matches: NormalizedMatch[] = [];
  const teams = new Map<string, { externalId: string; name: string }>();
  const seen = new Set<string>();
  let rejectedRecords = 0;
  const fetchedAt = options.fetchedAt ?? new Date().toISOString();

  rows.forEach((row, index) => {
    const externalId = `row-${index + 1}`;
    const homeName = blankToNull(row[options.mapping.homeTeam]);
    const awayName = blankToNull(row[options.mapping.awayTeam]);
    if (!homeName || !awayName) {
      rejectedRecords += 1;
      issues.push(issue("missing_team", "Home and away team columns are required", externalId));
      return;
    }
    if (homeName.toLowerCase() === awayName.toLowerCase()) {
      rejectedRecords += 1;
      issues.push(issue("invalid_record", "Home and away teams are the same", externalId));
      return;
    }
    const kickoff = parseCsvDate(row[options.mapping.date] ?? "", options.dateOrder, options.mapping.time ? row[options.mapping.time] : undefined);
    if (!kickoff) {
      rejectedRecords += 1;
      issues.push(issue("invalid_kickoff", "Date column is missing or not a real calendar date", externalId, options.mapping.date));
      return;
    }
    const homeGoals = options.mapping.homeGoals ? readGoals(row[options.mapping.homeGoals]) : null;
    const awayGoals = options.mapping.awayGoals ? readGoals(row[options.mapping.awayGoals]) : null;
    if (homeGoals === "invalid" || awayGoals === "invalid") {
      rejectedRecords += 1;
      issues.push(issue("invalid_result", "Goal columns must be empty or non-negative integers", externalId));
      return;
    }
    const homeExternalId = teamExternalId(options.source.identifier, homeName);
    const awayExternalId = teamExternalId(options.source.identifier, awayName);
    // Kickoff is not part of the identity. A later file with a new date keeps the same match.
    const matchExternalId = checksumPayload({
      competition: options.competition.externalId,
      season: options.season.externalId,
      home: homeName.toLowerCase(),
      away: awayName.toLowerCase(),
      round: options.mapping.round ? blankToNull(row[options.mapping.round]) : null,
    });
    if (seen.has(matchExternalId)) {
      rejectedRecords += 1;
      issues.push(issue("duplicate_match", "Duplicate match row", matchExternalId));
      return;
    }
    seen.add(matchExternalId);
    teams.set(homeExternalId, { externalId: homeExternalId, name: homeName });
    teams.set(awayExternalId, { externalId: awayExternalId, name: awayName });
    const status = homeGoals === null || awayGoals === null ? "UNKNOWN" : "FINISHED";
    const match: NormalizedMatch = {
      externalId: matchExternalId,
      homeTeamExternalId: homeExternalId,
      awayTeamExternalId: awayExternalId,
      kickoffTime: kickoff.instant,
      kickoffPrecision: kickoff.precision,
      status,
      homeGoals,
      awayGoals,
      venue: options.mapping.venue ? blankToNull(row[options.mapping.venue]) : null,
      round: options.mapping.round ? blankToNull(row[options.mapping.round]) : null,
      statistics: [],
      odds: [],
      snapshots: [],
      raw: {
        category: "MATCH",
        externalId: matchExternalId,
        payload: row,
        fetchedAt,
        sourceUpdatedAt: null,
        checksum: checksumPayload(row),
      },
    };
    matches.push(match);
  });

  const kickoffs = matches.map((match) => Date.parse(match.kickoffTime));
  return {
    source: options.source,
    competition: options.competition,
    season: {
      ...options.season,
      startDate: options.season.startDate ?? (kickoffs.length ? new Date(Math.min(...kickoffs)).toISOString() : null),
      endDate: options.season.endDate ?? (kickoffs.length ? new Date(Math.max(...kickoffs)).toISOString() : null),
    },
    teams: [...teams.values()].map((team) => ({
      ...team,
      shortName: null,
      country: options.competition.country,
      foundedYear: null,
    })),
    matches,
    issues,
    rejectedRecords,
  };
}

function teamExternalId(source: string, name: string): string {
  return createHash("sha256").update(`${source}:${name.trim().toLowerCase()}`).digest("hex").slice(0, 24);
}

function parseCsvDate(
  value: string,
  order: "DMY" | "MDY" | "YMD",
  time: string | undefined,
): { instant: string; isoDate: string; precision: "DATE_ONLY" | "CLOCK_WITHOUT_ZONE" } | null {
  const trimmed = value.trim();
  const dateParts = trimmed.split(/[./-]/);
  if (dateParts.length !== 3) {
    return null;
  }
  const numbers = dateParts.map((part) => Number(part));
  if (numbers.some((part) => !Number.isInteger(part))) {
    return null;
  }
  const [first, second, third] = numbers as [number, number, number];
  let year: number;
  let month: number;
  let day: number;
  if (order === "YMD") {
    year = expandYear(first);
    month = second;
    day = third;
  } else if (order === "MDY") {
    year = expandYear(third);
    month = first;
    day = second;
  } else {
    year = expandYear(third);
    day = first;
    month = second;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  const isoDate = probe.toISOString().slice(0, 10);
  const clock = parseClock(time);
  if (!clock) {
    return { instant: `${isoDate}T00:00:00.000Z`, isoDate, precision: "DATE_ONLY" };
  }
  return {
    instant: `${isoDate}T${clock}Z`,
    isoDate,
    precision: "CLOCK_WITHOUT_ZONE",
  };
}

function expandYear(year: number): number {
  if (year >= 100) {
    return year;
  }
  return year >= 50 ? 1900 + year : 2000 + year;
}

function parseClock(value: string | undefined): string | null {
  if (!value || !value.trim()) {
    return null;
  }
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? "0");
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return null;
  }
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.000`;
}

function emptyDataset(
  options: CsvNormalizeOptions,
  issues: ValidationIssue[],
  rejectedRecords: number,
): NormalizedDataset {
  return {
    source: options.source,
    competition: options.competition,
    season: options.season,
    teams: [],
    matches: [],
    issues,
    rejectedRecords,
  };
}
