import { blankToNull, readGoals } from "../quality.js";

export type ScoreSemantics = "REGULATION" | "AFTER_EXTRA_TIME" | "SHOOTOUT" | "UNKNOWN";

export interface InterpretedScore {
  homeGoals: number | null;
  awayGoals: number | null;
  reportedHomeGoals: number | null;
  reportedAwayGoals: number | null;
  scoreSemantics: ScoreSemantics;
  extraTimeMinutes: number | null;
  homeGoalsAfterExtraTime: number | null;
  awayGoalsAfterExtraTime: number | null;
  penaltyHomeGoals: number | null;
  penaltyAwayGoals: number | null;
  neutralVenue: boolean | null;
  noHomeAway: boolean | null;
  stage: string | null;
  leg: number | null;
  fixtureKey: string;
}

const REGULATION_HOME_FIELDS = ["homeGoalCountFT", "home_goals_ft", "ftHomeGoalCount", "homeFTGoalCount"] as const;
const REGULATION_AWAY_FIELDS = ["awayGoalCountFT", "away_goals_ft", "ftAwayGoalCount", "awayFTGoalCount"] as const;
const EXTRA_TIME_MINUTE_FIELDS = ["extraTimeMinutes", "extra_time_minutes", "etMinutes"] as const;
const PENALTY_HOME_FIELDS = ["homePenalties", "home_penalty_score", "penalties_home", "homePenaltyScore"] as const;
const PENALTY_AWAY_FIELDS = ["awayPenalties", "away_penalty_score", "penalties_away", "awayPenaltyScore"] as const;

type MinuteKind = "regulation" | "extra" | "penalty" | "ambiguous";

/**
 * League matches keep the provider total as the regulation score.
 * Cup matches use that total only when the payload distinguishes 90 minutes from extra time and penalties.
 */
export function interpretMatchScore(
  record: Record<string, unknown>,
  mode: "league" | "cup",
  externalId: string,
): InterpretedScore {
  const reportedHome = nullableGoals(record.homeGoalCount);
  const reportedAway = nullableGoals(record.awayGoalCount);
  const venue = readVenueFlags(record);
  const stage = blankToNull(record.stage) ?? blankToNull(record.round_name);
  const leg = readLeg(record.leg);
  const extraTimeMinutes = readExtraTimeMinutes(record);
  const penalties = readPenaltyPair(record);

  if (mode === "league") {
    return {
      homeGoals: reportedHome,
      awayGoals: reportedAway,
      reportedHomeGoals: null,
      reportedAwayGoals: null,
      scoreSemantics: "REGULATION",
      extraTimeMinutes,
      homeGoalsAfterExtraTime: null,
      awayGoalsAfterExtraTime: null,
      penaltyHomeGoals: penalties.home,
      penaltyAwayGoals: penalties.away,
      neutralVenue: venue.neutralVenue,
      noHomeAway: venue.noHomeAway,
      stage,
      leg,
      fixtureKey: "",
    };
  }

  const explicit = readExplicitRegulation(record);
  const minutes = splitGoalMinutes(record.homeGoals, record.awayGoals);
  const decidedByPenalties = penalties.home !== null || penalties.away !== null || minutes.homePenalty > 0 || minutes.awayPenalty > 0;

  if (explicit) {
    return cupScore({
      externalId,
      regulationHome: explicit.home,
      regulationAway: explicit.away,
      extraHome: null,
      extraAway: null,
      reportedHome,
      reportedAway,
      extraTimeMinutes,
      penalties,
      decidedByPenalties,
      venue,
      stage,
      leg,
      afterExtraTimeKnown: extraTimeMinutes !== null && extraTimeMinutes > 0,
    });
  }

  if (minutes.reliable) {
    const regulationPlusExtraHome = minutes.homeRegulation + minutes.homeExtra;
    const regulationPlusExtraAway = minutes.awayRegulation + minutes.awayExtra;
    const withPenaltiesHome = regulationPlusExtraHome + minutes.homePenalty;
    const withPenaltiesAway = regulationPlusExtraAway + minutes.awayPenalty;
    const matchesWithoutPenalties = reportedHome === regulationPlusExtraHome && reportedAway === regulationPlusExtraAway;
    const matchesWithPenalties = reportedHome === withPenaltiesHome && reportedAway === withPenaltiesAway;
    if (
      (reportedHome === null && reportedAway === null) ||
      matchesWithoutPenalties ||
      matchesWithPenalties
    ) {
      return cupScore({
        externalId,
        regulationHome: minutes.homeRegulation,
        regulationAway: minutes.awayRegulation,
        extraHome: minutes.homeExtra,
        extraAway: minutes.awayExtra,
        reportedHome,
        reportedAway,
        extraTimeMinutes,
        penalties,
        decidedByPenalties,
        venue,
        stage,
        leg,
        afterExtraTimeKnown: minutes.homeExtra > 0 || minutes.awayExtra > 0,
      });
    }
  }

  if (
    decidedByPenalties &&
    reportedHome === 0 &&
    reportedAway === 0 &&
    minutes.homeRegulation === 0 &&
    minutes.awayRegulation === 0 &&
    minutes.homeExtra === 0 &&
    minutes.awayExtra === 0 &&
    !minutes.ambiguous
  ) {
    return cupScore({
      externalId,
      regulationHome: 0,
      regulationAway: 0,
      extraHome: 0,
      extraAway: 0,
      reportedHome,
      reportedAway,
      extraTimeMinutes,
      penalties,
      decidedByPenalties: true,
      venue,
      stage,
      leg,
      afterExtraTimeKnown: false,
    });
  }

  if (extraTimeMinutes === 0 && !decidedByPenalties && reportedHome !== null && reportedAway !== null) {
    return cupScore({
      externalId,
      regulationHome: reportedHome,
      regulationAway: reportedAway,
      extraHome: 0,
      extraAway: 0,
      reportedHome,
      reportedAway,
      extraTimeMinutes,
      penalties,
      decidedByPenalties: false,
      venue,
      stage,
      leg,
      afterExtraTimeKnown: false,
    });
  }

  return {
    homeGoals: null,
    awayGoals: null,
    reportedHomeGoals: reportedHome,
    reportedAwayGoals: reportedAway,
    scoreSemantics: "UNKNOWN",
    extraTimeMinutes,
    homeGoalsAfterExtraTime: null,
    awayGoalsAfterExtraTime: null,
    penaltyHomeGoals: penalties.home,
    penaltyAwayGoals: penalties.away,
    neutralVenue: venue.neutralVenue,
    noHomeAway: venue.noHomeAway,
    stage,
    leg,
    fixtureKey: externalId,
  };
}

function cupScore(input: {
  externalId: string;
  regulationHome: number;
  regulationAway: number;
  extraHome: number | null;
  extraAway: number | null;
  reportedHome: number | null;
  reportedAway: number | null;
  extraTimeMinutes: number | null;
  penalties: { home: number | null; away: number | null };
  decidedByPenalties: boolean;
  venue: { neutralVenue: boolean | null; noHomeAway: boolean | null };
  stage: string | null;
  leg: number | null;
  afterExtraTimeKnown: boolean;
}): InterpretedScore {
  const extraHome = input.extraHome ?? 0;
  const extraAway = input.extraAway ?? 0;
  const semantics: ScoreSemantics = input.decidedByPenalties
    ? "SHOOTOUT"
    : input.afterExtraTimeKnown || extraHome > 0 || extraAway > 0
      ? "AFTER_EXTRA_TIME"
      : "REGULATION";
  const hasExtra = semantics === "AFTER_EXTRA_TIME" || (semantics === "SHOOTOUT" && (extraHome > 0 || extraAway > 0));
  return {
    homeGoals: input.regulationHome,
    awayGoals: input.regulationAway,
    reportedHomeGoals: input.reportedHome,
    reportedAwayGoals: input.reportedAway,
    scoreSemantics: semantics,
    extraTimeMinutes: input.extraTimeMinutes,
    homeGoalsAfterExtraTime: hasExtra ? input.regulationHome + extraHome : null,
    awayGoalsAfterExtraTime: hasExtra ? input.regulationAway + extraAway : null,
    penaltyHomeGoals: input.penalties.home,
    penaltyAwayGoals: input.penalties.away,
    neutralVenue: input.venue.neutralVenue,
    noHomeAway: input.venue.noHomeAway,
    stage: input.stage,
    leg: input.leg,
    fixtureKey: input.externalId,
  };
}

function nullableGoals(value: unknown): number | null {
  const goals = readGoals(value);
  return goals === "invalid" ? null : goals;
}

function readVenueFlags(record: Record<string, unknown>): { neutralVenue: boolean | null; noHomeAway: boolean | null } {
  const noHomeAway = readBoolean(record.no_home_away);
  if (noHomeAway === null) {
    return { neutralVenue: null, noHomeAway: null };
  }
  return { neutralVenue: noHomeAway ? true : null, noHomeAway };
}

function readBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === 1 || value === "1" || value === "true" || value === "yes") {
    return true;
  }
  if (value === 0 || value === "0" || value === "false" || value === "no") {
    return false;
  }
  return null;
}

function readLeg(value: unknown): number | null {
  const goals = readGoals(value);
  if (goals === "invalid" || goals === null || goals <= 0) {
    return null;
  }
  return goals;
}

function readExtraTimeMinutes(record: Record<string, unknown>): number | null {
  for (const field of EXTRA_TIME_MINUTE_FIELDS) {
    if (record[field] === undefined || record[field] === null || record[field] === "") {
      continue;
    }
    const parsed = readGoals(record[field]);
    if (parsed === "invalid" || parsed === null || parsed > 60) {
      return null;
    }
    return parsed;
  }
  return null;
}

function readPenaltyPair(record: Record<string, unknown>): { home: number | null; away: number | null } {
  return {
    home: firstGoals(record, PENALTY_HOME_FIELDS),
    away: firstGoals(record, PENALTY_AWAY_FIELDS),
  };
}

function readExplicitRegulation(record: Record<string, unknown>): { home: number; away: number } | null {
  const home = firstGoals(record, REGULATION_HOME_FIELDS);
  const away = firstGoals(record, REGULATION_AWAY_FIELDS);
  if (home === null || away === null) {
    return null;
  }
  return { home, away };
}

function firstGoals(record: Record<string, unknown>, fields: readonly string[]): number | null {
  for (const field of fields) {
    if (!(field in record) || record[field] === undefined || record[field] === null || record[field] === "") {
      continue;
    }
    const parsed = readGoals(record[field]);
    return parsed === "invalid" ? null : parsed;
  }
  return null;
}

function splitGoalMinutes(
  home: unknown,
  away: unknown,
): {
  reliable: boolean;
  ambiguous: boolean;
  homeRegulation: number;
  awayRegulation: number;
  homeExtra: number;
  awayExtra: number;
  homePenalty: number;
  awayPenalty: number;
} {
  const homeSplit = splitSide(home);
  const awaySplit = splitSide(away);
  const reliable = homeSplit.reliable && awaySplit.reliable;
  return {
    reliable,
    ambiguous: homeSplit.ambiguous || awaySplit.ambiguous,
    homeRegulation: homeSplit.regulation,
    awayRegulation: awaySplit.regulation,
    homeExtra: homeSplit.extra,
    awayExtra: awaySplit.extra,
    homePenalty: homeSplit.penalty,
    awayPenalty: awaySplit.penalty,
  };
}

function splitSide(value: unknown): {
  reliable: boolean;
  ambiguous: boolean;
  regulation: number;
  extra: number;
  penalty: number;
} {
  if (value === undefined || value === null) {
    return { reliable: false, ambiguous: false, regulation: 0, extra: 0, penalty: 0 };
  }
  if (!Array.isArray(value)) {
    return { reliable: false, ambiguous: true, regulation: 0, extra: 0, penalty: 0 };
  }
  let regulation = 0;
  let extra = 0;
  let penalty = 0;
  for (const entry of value) {
    const kind = classifyMinute(String(entry));
    if (kind === "ambiguous") {
      return { reliable: false, ambiguous: true, regulation: 0, extra: 0, penalty: 0 };
    }
    if (kind === "regulation") {
      regulation += 1;
    } else if (kind === "extra") {
      extra += 1;
    } else {
      penalty += 1;
    }
  }
  return { reliable: true, ambiguous: false, regulation, extra, penalty };
}

export function classifyMinute(token: string): MinuteKind {
  const text = token.trim().toLowerCase();
  if (!text) {
    return "ambiguous";
  }
  if (text.includes("pen")) {
    return "penalty";
  }
  const stoppage = /^(\d+)\+(\d+)$/.exec(text);
  if (stoppage) {
    const base = Number(stoppage[1]);
    const added = Number(stoppage[2]);
    if (base <= 90 && added <= 15) {
      return "regulation";
    }
    if (base > 90 && base <= 120 && added <= 15) {
      return "extra";
    }
    return "ambiguous";
  }
  if (!/^\d+$/.test(text)) {
    return "ambiguous";
  }
  const minute = Number(text);
  if (minute <= 90) {
    return "regulation";
  }
  if (minute <= 120) {
    return "extra";
  }
  return "ambiguous";
}
