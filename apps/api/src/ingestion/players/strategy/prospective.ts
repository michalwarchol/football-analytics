import { ASSUMED_PAGES_PER_SNAPSHOT, RETRIES_PER_NEW_PAGE } from "./constants.js";
import { isInstantKickoff, isWithdrawn, type StrategyFixture } from "./fixtures.js";
import { matchdayClusters } from "./schedules.js";
import { selectSnapshot } from "./selection.js";
import { ageDays, mondayOnOrBefore, parseInstant, predictionCutoffIso, round2, toIso, utcMidnight } from "./time.js";

export type ProspectiveStrategyId = "DAILY" | "BEFORE_EACH_MATCHDAY" | "TWICE_WEEKLY" | "WEEKLY" | "FIXTURE_AWARE";

export const PROSPECTIVE_STRATEGY_IDS: readonly ProspectiveStrategyId[] = [
  "DAILY",
  "BEFORE_EACH_MATCHDAY",
  "TWICE_WEEKLY",
  "WEEKLY",
  "FIXTURE_AWARE",
];

export interface LeaguePageCeiling {
  competitionKey: string;
  pages: number;
  pagesSource: "OBSERVED_COMPLETED_CHECKPOINT" | "ASSUMED_LARGEST_PREMIER_LEAGUE_SNAPSHOT";
}

export interface ProspectivePlan {
  strategyId: ProspectiveStrategyId;
  refreshes: number;
  refreshInstants: string[];
  blankIsoWeeksInHorizon: number;
  refreshesDuringBlankWeeks: number;
  remainingFixtures: number;
  predictionCutoffsAlreadyPassed: number;
  coveredRemainingFixtures: number;
  uncoveredRemainingFixtures: number;
  maximumAgeDays: number | null;
  postponedRemaining: number;
  minimumSuccessfulRequests: number;
  ceilingSuccessfulRequests: number;
  maximumHttpAttemptsAtOneRetry: number;
  ceilingRequestsPerWeek: number | null;
  ceilingRequestsPerMonth: number | null;
  authorized: false;
  /** A page-1 checksum is not evidence that later pages are unchanged. */
  skipsUnchangedLaterPages: false;
  pageOneChecksumProvesLaterPagesUnchanged: false;
  note: string;
  perLeague: Array<{ competitionKey: string; refreshes: number; ceilingSuccessfulRequests: number; uncoveredRemainingFixtures: number }>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export function planProspective(input: {
  strategyId: ProspectiveStrategyId;
  fixtures: StrategyFixture[];
  asOf: string;
  cutoffHours: number;
  pageCeilings: readonly LeaguePageCeiling[];
}): ProspectivePlan {
  const leagues = input.pageCeilings.length > 0 ? input.pageCeilings : [{ competitionKey: "unscoped", pages: ASSUMED_PAGES_PER_SNAPSHOT, pagesSource: "ASSUMED_LARGEST_PREMIER_LEAGUE_SNAPSHOT" as const }];
  const parts = leagues.map((ceiling) =>
    planLeague({
      ...input,
      fixtures: input.fixtures.filter((fixture) => fixture.competitionKey === ceiling.competitionKey),
      pageCeilings: [ceiling],
    }),
  );
  const horizonEnd = Math.max(parseInstant(input.asOf), ...input.fixtures.filter((fixture) => isInstantKickoff(fixture) && !isWithdrawn(fixture)).map((fixture) => parseInstant(predictionCutoffIso(fixture.kickoffTime, input.cutoffHours))));
  const horizonDays = Math.max((horizonEnd - parseInstant(input.asOf)) / DAY_MS, 1);
  const ceiling = parts.reduce((sum, part) => sum + part.ceilingSuccessfulRequests, 0);
  const ages = parts.map((part) => part.maximumAgeDays).filter((age): age is number => age !== null);
  return {
    strategyId: input.strategyId,
    refreshes: parts.reduce((sum, part) => sum + part.refreshes, 0),
    refreshInstants: [...new Set(parts.flatMap((part) => part.refreshInstants))].sort(),
    blankIsoWeeksInHorizon: Math.max(0, ...parts.map((part) => part.blankIsoWeeksInHorizon)),
    refreshesDuringBlankWeeks: parts.reduce((sum, part) => sum + part.refreshesDuringBlankWeeks, 0),
    remainingFixtures: parts.reduce((sum, part) => sum + part.remainingFixtures, 0),
    predictionCutoffsAlreadyPassed: parts.reduce((sum, part) => sum + part.predictionCutoffsAlreadyPassed, 0),
    coveredRemainingFixtures: parts.reduce((sum, part) => sum + part.coveredRemainingFixtures, 0),
    uncoveredRemainingFixtures: parts.reduce((sum, part) => sum + part.uncoveredRemainingFixtures, 0),
    maximumAgeDays: ages.length === 0 ? null : round2(Math.max(...ages)),
    postponedRemaining: parts.reduce((sum, part) => sum + part.postponedRemaining, 0),
    minimumSuccessfulRequests: ceiling,
    ceilingSuccessfulRequests: ceiling,
    maximumHttpAttemptsAtOneRetry: ceiling * (1 + RETRIES_PER_NEW_PAGE),
    ceilingRequestsPerWeek: round2(ceiling / (horizonDays / 7)),
    ceilingRequestsPerMonth: round2(ceiling / (horizonDays / 30.4375)),
    authorized: false,
    skipsUnchangedLaterPages: false,
    pageOneChecksumProvesLaterPagesUnchanged: false,
    note: "Each league is scheduled from its own fixtures. A league with no remaining cutoff is not requested. The request count is the full page ceiling. A matching checksum for page 1 does not show that later pages are unchanged, so later pages are still required. A postponed fixture uses its stored kickoff. A later reschedule needs a new authorization.",
    perLeague: parts.map((part, index) => ({
      competitionKey: leagues[index]?.competitionKey ?? "unscoped",
      refreshes: part.refreshes,
      ceilingSuccessfulRequests: part.ceilingSuccessfulRequests,
      uncoveredRemainingFixtures: part.uncoveredRemainingFixtures,
    })),
  };
}

function planLeague(input: {
  strategyId: ProspectiveStrategyId;
  fixtures: StrategyFixture[];
  asOf: string;
  cutoffHours: number;
  pageCeilings: readonly LeaguePageCeiling[];
}): ProspectivePlan {
  const asOf = parseInstant(input.asOf);
  const candidates = input.fixtures.filter((fixture) => isInstantKickoff(fixture) && !isWithdrawn(fixture));
  const remaining: Array<{ fixture: StrategyFixture; cutoff: number }> = [];
  let passed = 0;
  for (const fixture of candidates) {
    const cutoff = parseInstant(predictionCutoffIso(fixture.kickoffTime, input.cutoffHours));
    if (cutoff <= asOf) {
      passed += 1;
    } else {
      remaining.push({ fixture, cutoff });
    }
  }
  const horizonEnd = remaining.reduce((max, row) => Math.max(max, row.cutoff), asOf);
  const instants = refreshInstants(input.strategyId, remaining, asOf, horizonEnd);
  const selectedAges: number[] = [];
  let covered = 0;
  for (const row of remaining) {
    const selected = selectSnapshot(instants, toIso(row.cutoff));
    if (!selected) {
      continue;
    }
    covered += 1;
    selectedAges.push(ageDays(parseInstant(selected), row.cutoff));
  }
  const blankWeeks = blankIsoWeeks(asOf, horizonEnd, remaining.map((row) => row.fixture));
  const blankWeekKeys = new Set(blankWeeks);
  const refreshesDuringBlankWeeks = instants.filter((instant) => blankWeekKeys.has(weekKey(parseInstant(instant)))).length;
  const ceilingPages = input.pageCeilings.reduce((sum, league) => sum + league.pages, 0);
  const ceiling = instants.length * ceilingPages;
  const horizonDays = Math.max((horizonEnd - asOf) / DAY_MS, 1);
  return {
    strategyId: input.strategyId,
    refreshes: instants.length,
    refreshInstants: instants,
    blankIsoWeeksInHorizon: blankWeeks.length,
    refreshesDuringBlankWeeks,
    remainingFixtures: remaining.length,
    predictionCutoffsAlreadyPassed: passed,
    coveredRemainingFixtures: covered,
    uncoveredRemainingFixtures: remaining.length - covered,
    maximumAgeDays: selectedAges.length === 0 ? null : round2(Math.max(...selectedAges)),
    postponedRemaining: remaining.filter((row) => row.fixture.status === "POSTPONED").length,
    minimumSuccessfulRequests: ceiling,
    ceilingSuccessfulRequests: ceiling,
    maximumHttpAttemptsAtOneRetry: ceiling * (1 + RETRIES_PER_NEW_PAGE),
    ceilingRequestsPerWeek: round2(ceiling / (horizonDays / 7)),
    ceilingRequestsPerMonth: round2(ceiling / (horizonDays / 30.4375)),
    authorized: false,
    skipsUnchangedLaterPages: false,
    pageOneChecksumProvesLaterPagesUnchanged: false,
    note: "League plan before aggregation. Later pages are included because a page 1 checksum is not a whole-snapshot version.",
    perLeague: [],
  };
}

function refreshInstants(
  strategyId: ProspectiveStrategyId,
  remaining: Array<{ fixture: StrategyFixture; cutoff: number }>,
  asOf: number,
  horizonEnd: number,
): string[] {
  if (remaining.length === 0) {
    return [];
  }
  if (strategyId === "BEFORE_EACH_MATCHDAY") {
    return clusterInstants(remaining, asOf);
  }
  if (strategyId === "FIXTURE_AWARE") {
    return cutoffDateInstants(remaining, asOf);
  }
  const grid: number[] = [];
  if (strategyId === "DAILY") {
    let cursor = utcMidnight(asOf);
    while (cursor < horizonEnd) {
      if (cursor >= asOf && cursor < horizonEnd) {
        grid.push(cursor);
      }
      if (cursor < asOf && asOf < horizonEnd) {
        grid.push(asOf);
      }
      cursor += DAY_MS;
    }
  } else if (strategyId === "WEEKLY") {
    let cursor = mondayOnOrBefore(asOf);
    if (cursor < asOf) {
      cursor += 7 * DAY_MS;
    }
    while (cursor < horizonEnd) {
      grid.push(cursor);
      cursor += 7 * DAY_MS;
    }
  } else {
    let cursor = mondayOnOrBefore(asOf);
    while (cursor < horizonEnd) {
      const thursday = cursor + 3 * DAY_MS;
      if (cursor >= asOf && cursor < horizonEnd) {
        grid.push(cursor);
      }
      if (thursday >= asOf && thursday < horizonEnd) {
        grid.push(thursday);
      }
      cursor += 7 * DAY_MS;
    }
  }
  const earliest = Math.min(...remaining.map((row) => row.cutoff));
  const unique = [...new Set(grid)].filter((instant) => instant >= asOf && instant < horizonEnd).sort((left, right) => left - right);
  if (unique.every((instant) => instant >= earliest) && asOf < earliest) {
    unique.unshift(asOf);
  }
  return [...new Set(unique)].sort((left, right) => left - right).map((instant) => toIso(instant));
}

/** One refresh per UTC date that contains a prediction cutoff, placed before the earliest cutoff that day. */
function cutoffDateInstants(remaining: Array<{ fixture: StrategyFixture; cutoff: number }>, asOf: number): string[] {
  const byDate = new Map<number, number>();
  for (const row of remaining) {
    const day = utcMidnight(row.cutoff);
    const current = byDate.get(day);
    if (current === undefined || row.cutoff < current) {
      byDate.set(day, row.cutoff);
    }
  }
  const instants: number[] = [];
  for (const earliest of byDate.values()) {
    let instant = earliest - HOUR_MS;
    if (instant < asOf) {
      instant = asOf;
    }
    if (instant < earliest) {
      instants.push(instant);
    }
  }
  return [...new Set(instants)].sort((left, right) => left - right).map((instant) => toIso(instant));
}

function clusterInstants(remaining: Array<{ fixture: StrategyFixture; cutoff: number }>, asOf: number): string[] {
  const fixtures = remaining.map((row) => row.fixture);
  const instants: number[] = [];
  for (const cluster of matchdayClusters(fixtures)) {
    const ids = new Set(cluster.map((fixture) => fixture.matchId));
    const cutoffs = remaining.filter((row) => ids.has(row.fixture.matchId)).map((row) => row.cutoff);
    if (cutoffs.length === 0) {
      continue;
    }
    const earliest = Math.min(...cutoffs);
    let instant = earliest - HOUR_MS;
    if (instant < asOf) {
      instant = asOf;
    }
    if (instant < earliest) {
      instants.push(instant);
    }
  }
  return [...new Set(instants)].sort((left, right) => left - right).map((instant) => toIso(instant));
}

function blankIsoWeeks(asOf: number, horizonEnd: number, fixtures: StrategyFixture[]): string[] {
  const occupied = new Set(fixtures.map((fixture) => weekKey(parseInstant(fixture.kickoffTime))));
  const blank: string[] = [];
  let cursor = mondayOnOrBefore(asOf);
  while (cursor < horizonEnd) {
    const key = weekKey(cursor);
    if (!occupied.has(key)) {
      blank.push(key);
    }
    cursor += 7 * DAY_MS;
  }
  return blank;
}

function weekKey(epochMs: number): string {
  return toIso(mondayOnOrBefore(epochMs)).slice(0, 10);
}

export function defaultPageCeilings(observed: ReadonlyMap<string, number>): LeaguePageCeiling[] {
  const keys = ["premier-league", "la-liga", "serie-a", "bundesliga", "ligue-1"];
  return keys.map((competitionKey) => {
    const pages = observed.get(competitionKey);
    if (pages && pages > 0) {
      return { competitionKey, pages, pagesSource: "OBSERVED_COMPLETED_CHECKPOINT" as const };
    }
    return {
      competitionKey,
      pages: ASSUMED_PAGES_PER_SNAPSHOT,
      pagesSource: "ASSUMED_LARGEST_PREMIER_LEAGUE_SNAPSHOT" as const,
    };
  });
}
