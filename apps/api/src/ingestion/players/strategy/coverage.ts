import { EARLY_SEASON_DAYS, FRESHNESS_THRESHOLDS_DAYS } from "./constants.js";
import { finishedInstant, isInstantKickoff, isPostponed, isWithdrawn, type StrategyFixture } from "./fixtures.js";
import { selectAsOf, type SnapshotRef } from "./selection.js";
import { mean, median, parseInstant, percent, round2 } from "./time.js";

export interface CoveragePopulation {
  matches: number;
  covered: number;
  uncovered: number;
  coveredPercentage: number | null;
  averageAgeDays: number | null;
  medianAgeDays: number | null;
  maximumAgeDays: number | null;
  olderThan7Days: number;
  olderThan14Days: number;
  olderThan30Days: number;
  olderThan7DaysPercentage: number | null;
  olderThan14DaysPercentage: number | null;
  olderThan30DaysPercentage: number | null;
  earlySeasonMatches: number;
  earlySeasonCovered: number;
  earlySeasonCoveredPercentage: number | null;
}

export interface CoverageSummary {
  label: "SIMULATED_ACQUISITION" | "ACTUAL_STORED_SNAPSHOTS";
  playerStatisticsFabricated: false;
  finished: CoveragePopulation;
  postponed: {
    matches: number;
    covered: number;
    uncovered: number;
    note: string;
  };
  excludedNonInstant: number;
  excludedWithdrawn: number;
  byLeagueSeason: LeagueSeasonCoverage[];
}

export interface LeagueSeasonCoverage {
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  finishedMatches: number;
  covered: number;
  uncovered: number;
  postponed: number;
  postponedCovered: number;
  earlySeasonMatches: number;
  earlySeasonCovered: number;
  maximumAgeDays: number | null;
}

export function summarizeCoverage(input: {
  fixtures: StrategyFixture[];
  snapshots: readonly SnapshotRef[];
  cutoffHours: number;
  label: CoverageSummary["label"];
}): CoverageSummary {
  const finished = finishedInstant(input.fixtures);
  const postponed = input.fixtures.filter((fixture) => isInstantKickoff(fixture) && isPostponed(fixture));
  const finishedRows = assess(finished, input.snapshots, input.cutoffHours);
  const postponedRows = assess(postponed, input.snapshots, input.cutoffHours);
  return {
    label: input.label,
    playerStatisticsFabricated: false,
    finished: population(finishedRows),
    postponed: {
      matches: postponedRows.length,
      covered: postponedRows.filter((row) => row.covered).length,
      uncovered: postponedRows.filter((row) => !row.covered).length,
      note: "A postponed fixture uses its stored kickoff. The prediction cutoff is that kickoff minus cutoff hours. A later replay is not invented.",
    },
    excludedNonInstant: input.fixtures.filter((fixture) => !isInstantKickoff(fixture)).length,
    excludedWithdrawn: input.fixtures.filter((fixture) => isWithdrawn(fixture)).length,
    byLeagueSeason: byLeagueSeason(finishedRows, postponedRows),
  };
}

interface Assessed {
  fixture: StrategyFixture;
  covered: boolean;
  ageDays: number | null;
}

function assess(fixtures: StrategyFixture[], snapshots: readonly SnapshotRef[], cutoffHours: number): Assessed[] {
  return fixtures.map((fixture) => {
    const selected = selectAsOf({ snapshots, fixture, cutoffHours });
    return {
      fixture,
      covered: selected.covered,
      ageDays: selected.ageDays,
    };
  });
}

function population(rows: Assessed[]): CoveragePopulation {
  const coveredAges = rows.filter((row) => row.covered && row.ageDays !== null).map((row) => row.ageDays ?? 0);
  const covered = coveredAges.length;
  const early = earlySeasonRows(rows);
  const older = (days: number) => coveredAges.filter((age) => age > days).length;
  return {
    matches: rows.length,
    covered,
    uncovered: rows.length - covered,
    coveredPercentage: percent(covered, rows.length),
    averageAgeDays: roundOrNull(mean(coveredAges)),
    medianAgeDays: roundOrNull(median(coveredAges)),
    maximumAgeDays: coveredAges.length === 0 ? null : round2(Math.max(...coveredAges)),
    olderThan7Days: older(7),
    olderThan14Days: older(14),
    olderThan30Days: older(30),
    olderThan7DaysPercentage: percent(older(7), covered),
    olderThan14DaysPercentage: percent(older(14), covered),
    olderThan30DaysPercentage: percent(older(30), covered),
    earlySeasonMatches: early.length,
    earlySeasonCovered: early.filter((row) => row.covered).length,
    earlySeasonCoveredPercentage: percent(
      early.filter((row) => row.covered).length,
      early.length,
    ),
  };
}

function earlySeasonRows(rows: Assessed[]): Assessed[] {
  const firstBySeason = new Map<string, number>();
  for (const row of rows) {
    const key = `${row.fixture.competitionKey}|${row.fixture.seasonName}`;
    const kickoff = parseInstant(row.fixture.kickoffTime);
    const current = firstBySeason.get(key);
    if (current === undefined || kickoff < current) {
      firstBySeason.set(key, kickoff);
    }
  }
  const windowMs = EARLY_SEASON_DAYS * 24 * 60 * 60 * 1000;
  return rows.filter((row) => {
    const first = firstBySeason.get(`${row.fixture.competitionKey}|${row.fixture.seasonName}`);
    return first !== undefined && parseInstant(row.fixture.kickoffTime) < first + windowMs;
  });
}

function byLeagueSeason(finishedRows: Assessed[], postponedRows: Assessed[]): LeagueSeasonCoverage[] {
  const keys = new Set<string>();
  for (const row of [...finishedRows, ...postponedRows]) {
    keys.add(`${row.fixture.competitionKey}|${row.fixture.seasonName}`);
  }
  return [...keys].sort().map((key) => {
    const finished = finishedRows.filter((row) => `${row.fixture.competitionKey}|${row.fixture.seasonName}` === key);
    const postponed = postponedRows.filter((row) => `${row.fixture.competitionKey}|${row.fixture.seasonName}` === key);
    const sample = finished[0]?.fixture ?? postponed[0]?.fixture;
    const ages = finished.filter((row) => row.ageDays !== null).map((row) => row.ageDays ?? 0);
    const early = earlySeasonRows(finished);
    return {
      competitionKey: sample?.competitionKey ?? key,
      competitionName: sample?.competitionName ?? key,
      seasonName: sample?.seasonName ?? key,
      finishedMatches: finished.length,
      covered: finished.filter((row) => row.covered).length,
      uncovered: finished.filter((row) => !row.covered).length,
      postponed: postponed.length,
      postponedCovered: postponed.filter((row) => row.covered).length,
      earlySeasonMatches: early.length,
      earlySeasonCovered: early.filter((row) => row.covered).length,
      maximumAgeDays: ages.length === 0 ? null : round2(Math.max(...ages)),
    };
  });
}

function roundOrNull(value: number | null): number | null {
  return value === null ? null : round2(value);
}

export const COVERAGE_THRESHOLDS = FRESHNESS_THRESHOLDS_DAYS;
