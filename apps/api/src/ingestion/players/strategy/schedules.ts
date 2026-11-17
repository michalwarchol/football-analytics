import type { StrategyFixture } from "./fixtures.js";
import { leagueSeasonKey } from "./fixtures.js";
import { addMonths, mondayOnOrBefore, monthStart, parseInstant, predictionCutoffIso, toIso, utcMidnight } from "./time.js";

export type HistoricalStrategyId =
  | "THREE_PER_SEASON"
  | "FIVE_PER_SEASON"
  | "MONTHLY"
  | "BIWEEKLY"
  | "WEEKLY"
  | "BEFORE_EACH_MATCHDAY";

export const HISTORICAL_STRATEGY_IDS: readonly HistoricalStrategyId[] = [
  "THREE_PER_SEASON",
  "FIVE_PER_SEASON",
  "MONTHLY",
  "BIWEEKLY",
  "WEEKLY",
  "BEFORE_EACH_MATCHDAY",
];

export interface PlannedSnapshot {
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  requestedCutoff: string;
  strategyId: HistoricalStrategyId;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * A matchday stays together when kickoffs are under three days apart and the cluster
 * does not stretch more than three days past its first kickoff date. Friday through Monday
 * can share a snapshot. A run of matches every other day is split, so one snapshot is not
 * asked to cover a month. The count is not assumed to be 38.
 */
export function matchdayClusters(fixtures: StrategyFixture[]): StrategyFixture[][] {
  const sorted = [...fixtures].sort((left, right) => parseInstant(left.kickoffTime) - parseInstant(right.kickoffTime) || left.matchId.localeCompare(right.matchId));
  const clusters: StrategyFixture[][] = [];
  for (const fixture of sorted) {
    const current = clusters.at(-1);
    const first = current?.[0];
    const previous = current?.at(-1);
    if (!current || !first || !previous) {
      clusters.push([fixture]);
      continue;
    }
    const gapFromPrevious = (utcMidnight(parseInstant(fixture.kickoffTime)) - utcMidnight(parseInstant(previous.kickoffTime))) / DAY_MS;
    const spanFromFirst = (utcMidnight(parseInstant(fixture.kickoffTime)) - utcMidnight(parseInstant(first.kickoffTime))) / DAY_MS;
    if (gapFromPrevious >= 3 || spanFromFirst > 3) {
      clusters.push([fixture]);
    } else {
      current.push(fixture);
    }
  }
  return clusters;
}

export function planHistoricalSnapshots(input: {
  strategyId: HistoricalStrategyId;
  fixtures: StrategyFixture[];
  cutoffHours: number;
}): PlannedSnapshot[] {
  const planned: PlannedSnapshot[] = [];
  const groups = new Map<string, StrategyFixture[]>();
  for (const fixture of input.fixtures) {
    const key = leagueSeasonKey(fixture);
    const existing = groups.get(key);
    if (existing) {
      existing.push(fixture);
    } else {
      groups.set(key, [fixture]);
    }
  }
  for (const fixtures of groups.values()) {
    const sample = fixtures[0];
    if (!sample || fixtures.length === 0) {
      continue;
    }
    const instants = snapshotInstants(input.strategyId, fixtures, input.cutoffHours);
    for (const instant of instants) {
      planned.push({
        competitionKey: sample.competitionKey,
        competitionName: sample.competitionName,
        seasonName: sample.seasonName,
        requestedCutoff: instant,
        strategyId: input.strategyId,
      });
    }
  }
  return planned;
}

function snapshotInstants(strategyId: HistoricalStrategyId, fixtures: StrategyFixture[], cutoffHours: number): string[] {
  const cutoffs = fixtures.map((fixture) => parseInstant(predictionCutoffIso(fixture.kickoffTime, cutoffHours)));
  const kickoffs = fixtures.map((fixture) => parseInstant(fixture.kickoffTime));
  const firstCutoff = Math.min(...cutoffs);
  const lastCutoff = Math.max(...cutoffs);
  const lastKickoff = Math.max(...kickoffs);
  if (strategyId === "THREE_PER_SEASON" || strategyId === "FIVE_PER_SEASON") {
    const count = strategyId === "THREE_PER_SEASON" ? 3 : 5;
    return fractionInstants(firstCutoff, lastKickoff, count);
  }
  if (strategyId === "MONTHLY") {
    return monthlyInstants(firstCutoff, lastKickoff);
  }
  if (strategyId === "WEEKLY" || strategyId === "BIWEEKLY") {
    const stepDays = strategyId === "WEEKLY" ? 7 : 14;
    return steppedInstants(firstCutoff, lastCutoff, stepDays);
  }
  return matchdayInstants(fixtures, cutoffHours, lastKickoff);
}

/**
 * The first snapshot is one hour before the earliest prediction cutoff.
 * Later snapshots sit at k/count of the span from that cutoff to the last kickoff.
 * A snapshot at or after the last kickoff is outside the season and is not emitted.
 */
function fractionInstants(firstCutoff: number, lastKickoff: number, count: number): string[] {
  const span = Math.max(lastKickoff - firstCutoff, 1);
  const instants: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const instant = index === 0 ? firstCutoff - HOUR_MS : firstCutoff + (index / count) * span;
    if (instant < lastKickoff) {
      instants.push(instant);
    }
  }
  return uniqueIso(instants);
}

function monthlyInstants(firstCutoff: number, lastKickoff: number): string[] {
  const instants: number[] = [];
  let cursor = monthStart(firstCutoff - 1);
  const end = monthStart(lastKickoff);
  while (cursor <= end) {
    if (cursor < lastKickoff) {
      instants.push(cursor);
    }
    cursor = addMonths(cursor, 1);
  }
  return uniqueIso(instants);
}

function steppedInstants(firstCutoff: number, lastCutoff: number, stepDays: number): string[] {
  const instants: number[] = [];
  let cursor = mondayOnOrBefore(firstCutoff - 1);
  while (cursor < lastCutoff) {
    instants.push(cursor);
    cursor += stepDays * DAY_MS;
  }
  return uniqueIso(instants);
}

function matchdayInstants(fixtures: StrategyFixture[], cutoffHours: number, lastKickoff: number): string[] {
  const instants: number[] = [];
  for (const cluster of matchdayClusters(fixtures)) {
    const earliest = Math.min(...cluster.map((fixture) => parseInstant(predictionCutoffIso(fixture.kickoffTime, cutoffHours))));
    const instant = earliest - HOUR_MS;
    if (instant < lastKickoff) {
      instants.push(instant);
    }
  }
  return uniqueIso(instants);
}

function uniqueIso(instants: number[]): string[] {
  return [...new Set(instants.map((instant) => toIso(instant)))].sort();
}
