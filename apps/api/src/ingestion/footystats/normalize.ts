import { usesCupScoreRules } from "../competitions/classification.js";
import {
  blankToNull,
  checksumPayload,
  issue,
  parseKickoff,
  readCount,
  readDecimalStat,
  readGoals,
} from "../quality.js";
import { interpretMatchScore } from "./score-semantics.js";
import { isMissingCount, isPlayedStatus, scoreForStatus } from "./unplayed-score.js";
import type {
  CompetitionRef,
  NormalizedDataset,
  NormalizedMatch,
  NormalizedStatistic,
  NormalizedTeam,
  ValidationIssue,
} from "../types.js";

const MATCH_STATUSES = {
  complete: "FINISHED",
  completed: "FINISHED",
  finished: "FINISHED",
  live: "LIVE",
  inplay: "LIVE",
  scheduled: "SCHEDULED",
  incomplete: "SCHEDULED",
  notstarted: "SCHEDULED",
  postponed: "POSTPONED",
  cancelled: "CANCELLED",
  canceled: "CANCELLED",
  abandoned: "ABANDONED",
} as const;

export interface FootyStatsNormalizeContext {
  competition: CompetitionRef;
  seasonExternalId: string;
  seasonName?: string;
  fetchedAt: string;
  /**
   * Omitted flags keep the historical default and include the field.
   * Existing single-season imports do not set this object.
   */
  include?: {
    matchStatistics?: boolean;
    teamStatistics?: boolean;
    odds?: boolean;
  };
}

export function normalizeFootyStatsMatches(
  matches: unknown[],
  context: FootyStatsNormalizeContext,
): NormalizedDataset {
  const issues: ValidationIssue[] = [];
  const normalized: NormalizedMatch[] = [];
  const teams = new Map<string, NormalizedTeam>();
  const seenMatchIds = new Set<string>();
  let rejectedRecords = 0;
  let seasonName = context.seasonName ?? null;

  for (const entry of matches) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      rejectedRecords += 1;
      issues.push(issue("invalid_record", "Match entry is not an object"));
      continue;
    }
    const record = entry as Record<string, unknown>;
    const externalId = record.id === undefined || record.id === null ? undefined : String(record.id);
    const result = normalizeMatch(record, externalId, context, seenMatchIds, seasonName, issues);
    if (!result) {
      rejectedRecords += 1;
      continue;
    }
    seasonName = result.seasonName;
    seenMatchIds.add(result.match.externalId);
    rememberTeam(teams, result.match.homeTeamExternalId, result.homeName, issues);
    rememberTeam(teams, result.match.awayTeamExternalId, result.awayName, issues);
    normalized.push(result.match);
  }

  if (!seasonName) {
    issues.push(issue("missing_field", "Season name was not present in the response or the request", context.seasonExternalId, "season"));
    seasonName = context.seasonExternalId;
  }

  const kickoffs = normalized.map((match) => Date.parse(match.kickoffTime));
  const startDate = kickoffs.length > 0 ? new Date(Math.min(...kickoffs)).toISOString() : null;
  const endDate = kickoffs.length > 0 ? new Date(Math.max(...kickoffs)).toISOString() : null;

  return {
    source: {
      identifier: "footystats",
      name: "FootyStats",
    },
    competition: context.competition,
    season: {
      externalId: context.seasonExternalId,
      name: seasonName,
      startDate,
      endDate,
    },
    teams: [...teams.values()],
    matches: normalized,
    issues,
    rejectedRecords,
  };
}

function normalizeMatch(
  record: Record<string, unknown>,
  externalId: string | undefined,
  context: FootyStatsNormalizeContext,
  seenMatchIds: Set<string>,
  seasonName: string | null,
  issues: ValidationIssue[],
): { match: NormalizedMatch; homeName: string; awayName: string; seasonName: string } | null {
  if (!externalId) {
    issues.push(issue("missing_field", "Match id is missing", undefined, "id"));
    return null;
  }
  if (seenMatchIds.has(externalId)) {
    issues.push(issue("duplicate_match", "Duplicate match id in the provider response", externalId, "id"));
    return null;
  }
  if (record.homeID === undefined || record.homeID === null || record.awayID === undefined || record.awayID === null) {
    issues.push(issue("missing_team", "homeID and awayID are required", externalId));
    return null;
  }
  const homeTeamExternalId = String(record.homeID);
  const awayTeamExternalId = String(record.awayID);
  if (homeTeamExternalId === awayTeamExternalId) {
    issues.push(issue("invalid_record", "Home and away team identifiers are the same", externalId));
    return null;
  }
  const homeName = blankToNull(record.home_name);
  const awayName = blankToNull(record.away_name);
  if (!homeName || !awayName) {
    issues.push(issue("missing_team", "Home and away team names are required", externalId));
    return null;
  }

  const kickoff = parseKickoff(record.date_unix);
  if (!kickoff) {
    issues.push(issue("invalid_kickoff", "date_unix is missing or outside 1900-2100", externalId, "date_unix"));
    return null;
  }

  if (
    record.competition_id !== undefined &&
    record.competition_id !== null &&
    String(record.competition_id) !== context.seasonExternalId
  ) {
    issues.push(
      issue(
        "inconsistent_identifier",
        `competition_id ${String(record.competition_id)} does not match requested season ${context.seasonExternalId}. FootyStats uses this field as the season id.`,
        externalId,
        "competition_id",
      ),
    );
    return null;
  }

  const payloadSeason = blankToNull(record.season);
  const resolvedSeason = payloadSeason ?? seasonName ?? context.seasonName ?? null;
  if (!resolvedSeason) {
    issues.push(issue("missing_field", "Season name is missing", externalId, "season"));
    return null;
  }
  if (seasonName && payloadSeason && payloadSeason !== seasonName) {
    issues.push(
      issue(
        "inconsistent_identifier",
        `Season ${payloadSeason} does not match ${seasonName}`,
        externalId,
        "season",
      ),
    );
    return null;
  }

  const homeGoals = readGoals(record.homeGoalCount);
  const awayGoals = readGoals(record.awayGoalCount);
  if (homeGoals === "invalid" || awayGoals === "invalid") {
    issues.push(issue("invalid_result", "Goal counts must be missing or non-negative integers", externalId));
    return null;
  }
  const score = interpretMatchScore(
    record,
    usesCupScoreRules(context.competition.category) ? "cup" : "league",
    externalId,
  );

  const statusKey = blankToNull(record.status)?.toLowerCase().replaceAll(/[\s_-]/g, "") ?? "";
  const status = MATCH_STATUSES[statusKey as keyof typeof MATCH_STATUSES] ?? "UNKNOWN";
  const storedScore = scoreForStatus(status, score);
  const roundNumber = readCount(record, "game_week", issues, externalId);
  const includeStatistics = context.include?.matchStatistics !== false && isPlayedStatus(status);
  const includeSnapshots = context.include?.teamStatistics !== false;
  const includeOdds = context.include?.odds !== false;
  const homeStats = includeStatistics
    ? teamStats(record, "team_a", homeTeamExternalId, "team_b", issues, externalId)
    : null;
  const awayStats = includeStatistics
    ? teamStats(record, "team_b", awayTeamExternalId, "team_a", issues, externalId)
    : null;

  return {
    seasonName: resolvedSeason,
    homeName,
    awayName,
    match: {
      externalId,
      homeTeamExternalId,
      awayTeamExternalId,
      kickoffTime: kickoff.toISOString(),
      kickoffPrecision: "INSTANT",
      status,
      homeGoals: storedScore.homeGoals,
      awayGoals: storedScore.awayGoals,
      venue: blankToNull(record.stadium_name),
      round: roundNumber && roundNumber > 0 ? String(roundNumber) : null,
      fixtureKey: storedScore.fixtureKey,
      scoreSemantics: storedScore.scoreSemantics,
      reportedHomeGoals: storedScore.reportedHomeGoals,
      reportedAwayGoals: storedScore.reportedAwayGoals,
      extraTimeMinutes: storedScore.extraTimeMinutes,
      homeGoalsAfterExtraTime: storedScore.homeGoalsAfterExtraTime,
      awayGoalsAfterExtraTime: storedScore.awayGoalsAfterExtraTime,
      penaltyHomeGoals: storedScore.penaltyHomeGoals,
      penaltyAwayGoals: storedScore.penaltyAwayGoals,
      neutralVenue: score.neutralVenue,
      noHomeAway: score.noHomeAway,
      stage: score.stage,
      leg: score.leg,
      statistics: [homeStats, awayStats].filter((stats): stats is NormalizedStatistic => stats !== null),
      odds: includeOdds ? readMatchOdds(record, issues, externalId) : [],
      snapshots: includeSnapshots
        ? readSnapshots(record, homeTeamExternalId, awayTeamExternalId, kickoff, context.fetchedAt)
        : [],
      raw: {
        category: "MATCH",
        externalId,
        payload: record,
        fetchedAt: context.fetchedAt,
        sourceUpdatedAt: null,
        checksum: checksumPayload(record),
      },
    },
  };
}

function readProviderCount(
  record: Record<string, unknown>,
  field: string,
  issues: ValidationIssue[],
  externalId: string,
): number | null {
  if (isMissingCount(record[field])) {
    return null;
  }
  return readCount(record, field, issues, externalId);
}

function teamStats(
  record: Record<string, unknown>,
  prefix: "team_a" | "team_b",
  teamExternalId: string,
  opponentPrefix: "team_a" | "team_b",
  issues: ValidationIssue[],
  externalId: string,
): NormalizedStatistic | null {
  const shots = readProviderCount(record, `${prefix}_shots`, issues, externalId);
  const shotsOnTarget = readProviderCount(record, `${prefix}_shotsOnTarget`, issues, externalId);
  const corners = readProviderCount(record, `${prefix}_corners`, issues, externalId);
  const fouls = readProviderCount(record, `${prefix}_fouls`, issues, externalId);
  const yellowCards = readProviderCount(record, `${prefix}_yellow_cards`, issues, externalId);
  const redCards = readProviderCount(record, `${prefix}_red_cards`, issues, externalId);
  const possession = readDecimalStat(record, `${prefix}_possession`, issues, externalId, { min: 0, max: 100 });
  let xG = readDecimalStat(record, `${prefix}_xg`, issues, externalId);
  let xGA = readDecimalStat(record, `${opponentPrefix}_xg`, issues, externalId);
  // FootyStats sends -1 for an unavailable count and 0 expected goals in the same payload.
  // A measured 0 xG is kept when the shot count itself is present.
  if (isMissingCount(record[`${prefix}_shots`]) && xG === 0) {
    xG = null;
  }
  if (isMissingCount(record[`${opponentPrefix}_shots`]) && xGA === 0) {
    xGA = null;
  }
  const shotsOnTargetWithinShots =
    shots !== null && shotsOnTarget !== null && shotsOnTarget > shots ? null : shotsOnTarget;
  if (shots !== null && shotsOnTarget !== null && shotsOnTarget > shots) {
    issues.push(
      issue(
        "invalid_statistic",
        "Shots on target cannot exceed shots",
        externalId,
        `${prefix}_shotsOnTarget`,
      ),
    );
  }
  const shotsOffTarget = readProviderCount(record, `${prefix}_shotsOffTarget`, issues, externalId);
  const offsides = readProviderCount(record, `${prefix}_offsides`, issues, externalId);
  const additional: Record<string, number> = {};
  if (shotsOffTarget !== null) {
    additional.shotsOffTarget = shotsOffTarget;
  }
  if (offsides !== null) {
    additional.offsides = offsides;
  }
  const hasCore = [shots, shotsOnTarget, corners, fouls, yellowCards, redCards, possession, xG, xGA].some(
    (value) => value !== null,
  );
  if (!hasCore && Object.keys(additional).length === 0) {
    return null;
  }
  return {
    teamExternalId,
    possession,
    shots,
    shotsOnTarget: shotsOnTargetWithinShots,
    corners,
    fouls,
    yellowCards,
    redCards,
    xG,
    xGA,
    additionalMetrics: Object.keys(additional).length > 0 ? additional : null,
  };
}

function readMatchOdds(
  record: Record<string, unknown>,
  issues: ValidationIssue[],
  externalId: string,
): NormalizedMatch["odds"] {
  const odds: NormalizedMatch["odds"] = [];
  const resultSelections = [
    ["home", "odds_ft_1"],
    ["draw", "odds_ft_x"],
    ["away", "odds_ft_2"],
  ] as const;
  for (const [selection, field] of resultSelections) {
    pushOdds(odds, record, issues, externalId, {
      field,
      market: "1x2",
      period: "FULL_TIME",
      line: null,
      selection,
    });
  }
  for (const [field, value] of Object.entries(record)) {
    const totals = /^odds_ft_(over|under)(\d{2})$/.exec(field);
    if (!totals || value === undefined) {
      continue;
    }
    const line = Number(totals[2]) / 10;
    pushOdds(odds, record, issues, externalId, {
      field,
      market: "totals",
      period: "FULL_TIME",
      line,
      selection: totals[1] === "over" ? "over" : "under",
    });
  }
  pushOdds(odds, record, issues, externalId, {
    field: "odds_btts_yes",
    market: "btts",
    period: "FULL_TIME",
    line: null,
    selection: "yes",
  });
  pushOdds(odds, record, issues, externalId, {
    field: "odds_btts_no",
    market: "btts",
    period: "FULL_TIME",
    line: null,
    selection: "no",
  });
  return odds;
}

function pushOdds(
  odds: NormalizedMatch["odds"],
  record: Record<string, unknown>,
  issues: ValidationIssue[],
  externalId: string,
  price: {
    field: string;
    market: string;
    period: NormalizedMatch["odds"][number]["period"];
    line: number | null;
    selection: string;
  },
): void {
  if (!(price.field in record) || record[price.field] === null || record[price.field] === undefined || record[price.field] === "") {
    return;
  }
  const rawPrice = record[price.field];
  const decimalOdds = typeof rawPrice === "number" ? rawPrice : Number(rawPrice);
  if (!Number.isFinite(decimalOdds) || decimalOdds < 0) {
    issues.push(issue("invalid_odds", `${price.field} is not a usable decimal price`, externalId, price.field));
    return;
  }
  // FootyStats uses 0 as an empty sentinel. Any other price at or below 1 is invalid.
  if (decimalOdds === 0) {
    return;
  }
  if (decimalOdds <= 1) {
    issues.push(issue("invalid_odds", `${price.field} must be greater than 1 when it is present`, externalId, price.field));
    return;
  }
  odds.push({
    bookmaker: "unspecified",
    market: price.market,
    period: price.period,
    line: price.line,
    providerMarketId: price.field,
    selection: price.selection,
    decimalOdds,
    capturedAt: null,
    timingKnown: false,
  });
}

function readSnapshots(
  record: Record<string, unknown>,
  homeTeamExternalId: string,
  awayTeamExternalId: string,
  kickoff: Date,
  fetchedAt: string,
): NormalizedMatch["snapshots"] {
  const asOf = kickoff.toISOString();
  const snapshots: NormalizedMatch["snapshots"] = [];
  const home = snapshotStats(record, "pre_match_home_ppg", "pre_match_teamA_overall_ppg");
  const away = snapshotStats(record, "pre_match_away_ppg", "pre_match_teamB_overall_ppg");
  if (home) {
    snapshots.push(teamSnapshot(homeTeamExternalId, asOf, fetchedAt, home));
  }
  if (away) {
    snapshots.push(teamSnapshot(awayTeamExternalId, asOf, fetchedAt, away));
  }
  return snapshots;
}

function teamSnapshot(
  teamExternalId: string,
  asOf: string,
  fetchedAt: string,
  statistics: Record<string, number | string | null>,
): NormalizedMatch["snapshots"][number] {
  return {
    teamExternalId,
    asOf,
    periodStart: null,
    periodEnd: null,
    publishedAt: null,
    fetchedAt,
    availability: "UNKNOWN",
    statistics,
  };
}

function snapshotStats(
  record: Record<string, unknown>,
  sideField: string,
  overallField: string,
): Record<string, number | string | null> | null {
  const hasSide = sideField in record && record[sideField] !== null && record[sideField] !== undefined;
  const hasOverall = overallField in record && record[overallField] !== null && record[overallField] !== undefined;
  if (!hasSide && !hasOverall) {
    return null;
  }
  const side = hasSide ? Number(record[sideField]) : null;
  const overall = hasOverall ? Number(record[overallField]) : null;
  if ((side !== null && !Number.isFinite(side)) || (overall !== null && !Number.isFinite(overall))) {
    return null;
  }
  return {
    preMatchSidePpg: side,
    preMatchOverallPpg: overall,
    source: "footystats",
  };
}

function rememberTeam(
  teams: Map<string, NormalizedTeam>,
  externalId: string,
  name: string,
  issues: ValidationIssue[],
): void {
  const existing = teams.get(externalId);
  if (!existing) {
    teams.set(externalId, {
      externalId,
      name,
      shortName: null,
      country: null,
      foundedYear: null,
    });
    return;
  }
  if (existing.name !== name) {
    issues.push(
      issue(
        "inconsistent_identifier",
        `Team ${externalId} was named both "${existing.name}" and "${name}"`,
        externalId,
        "name",
      ),
    );
  }
}
