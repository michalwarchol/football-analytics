import {
  COMPETITIONS,
  CURRENT_SEASON,
  DEFAULT_CUTOFF_HOURS,
  EXPOSED_DEVELOPMENT_VALIDATION_SEASON,
  EXPOSED_HOLDOUT_SEASONS,
  HISTORICAL_SEASONS,
  ORIGINAL_TRAIN_SEASONS,
  PLANNING_AS_OF,
  STORED_SNAPSHOTS,
  STRATEGY_PHASE,
} from "./constants.js";
import { buildFeatureCatalog, type FeatureCatalog } from "./catalog.js";
import { summarizeCoverage, type CoverageSummary } from "./coverage.js";
import { estimateRequests, type RequestEstimate } from "./estimate.js";
import { finishedInstant, groupByLeagueSeason, postponedInstant, type StrategyFixture } from "./fixtures.js";
import { PROSPECTIVE_POLICY_RULES } from "./provenance-policy.js";
import { defaultPageCeilings, planProspective, PROSPECTIVE_STRATEGY_IDS, type LeaguePageCeiling, type ProspectivePlan, type ProspectiveStrategyId } from "./prospective.js";
import { HISTORICAL_STRATEGY_IDS, matchdayClusters, planHistoricalSnapshots, type HistoricalStrategyId, type PlannedSnapshot } from "./schedules.js";
import { buildValidationPilot, type PilotPlayer, type ValidationPilot } from "./validation-pilot.js";

export interface LeagueCalendar {
  competitionKey: string;
  competitionName: string;
  seasons: number;
  finishedMatches: number;
  matchdayClusters: number;
  minimumMatchdaysInASeason: number | null;
  maximumMatchdaysInASeason: number | null;
  distinctKickoffDates: number;
}

export interface HistoricalStrategyReport {
  id: HistoricalStrategyId;
  description: string;
  estimate: RequestEstimate;
  simulated: CoverageSummary;
}

export interface PilotScopeReport {
  id: "A" | "B" | "C" | "D";
  name: string;
  leagues: string[];
  seasons: string[];
  finishedMatches: number;
  recommendedStrategy: HistoricalStrategyId;
  potentialCoveredFixtures: number;
  uncoveredFixtures: number;
  requiredSnapshots: number;
  newSuccessfulRequests: number;
  maximumHttpAttemptsIncludingOneRetry: number;
  cachedPagesReused: number;
  storedSnapshotsInScopeButNotOnThisGrid: number;
  storageBytesForNewPages: number;
  trainingMatches: number;
  exposedDevelopmentValidationMatches: number;
  exposedHoldoutMatches: number;
  untouchedTestMatches: null;
  limitations: string[];
}

export interface StrategyReport {
  phase: typeof STRATEGY_PHASE;
  providerRequests: 0;
  httpRequests: 0;
  productionTablesMutated: false;
  predictionsModified: false;
  modelsTrained: false;
  playerIngestionActivated: false;
  historicalSnapshotsEnabled: false;
  playerStatisticsFabricated: false;
  cutoffHours: number;
  predictionCutoffRule: "prediction_cutoff = kickoff_time - cutoff_hours. Kickoff time is not the cutoff.";
  planningAsOf: string;
  leagueCalendar: LeagueCalendar[];
  historicalStrategies: HistoricalStrategyReport[];
  recommendedHistoricalStrategy: {
    id: HistoricalStrategyId;
    rule: string;
  };
  actualStoredCoverage: CoverageSummary;
  independentlyVerifiedCoverage: {
    status: "UNVERIFIED";
    coveredFixtures: null;
    note: string;
  };
  pilotScopes: PilotScopeReport[];
  recommendedPilot: {
    id: "B";
    reason: string;
  };
  validationPilot: ValidationPilot | { status: "SOURCE_MISSING"; note: string };
  prospective: ProspectivePlan[];
  prospectivePageCeilings: LeaguePageCeiling[];
  recommendedProspectiveStrategy: {
    id: ProspectiveStrategyId;
    rule: string;
  };
  prospectiveExecutionPlan: string[];
  provenancePolicy: {
    productionFunction: "playerSnapshotUsableBeforeCutoff";
    productionFunctionModified: false;
    rules: readonly string[];
  };
  featureCatalog: FeatureCatalog;
  config: {
    currentSeasonPlayerIngestionEnabled: boolean;
    playerIngestionConfigEnabled: boolean;
    historicalSnapshots: boolean;
  };
  localEvidence: {
    currentPlayerSeasonRows: number | null;
    premierLeague2022PlayerMatchRows: number | null;
    premierLeague2022DatedMemberships: number | null;
  };
  tableCountsUnchanged: boolean | null;
}

const DESCRIPTIONS: Record<HistoricalStrategyId, string> = {
  THREE_PER_SEASON: "Three snapshots per league-season. The first is one hour before the earliest prediction cutoff. The later two split the span from that cutoff to the last kickoff.",
  FIVE_PER_SEASON: "Five snapshots per league-season, placed on the same span as the three-snapshot grid.",
  MONTHLY: "One snapshot at 00:00 UTC on the first day of each month from the month of the earliest prediction cutoff through the month of the last kickoff.",
  BIWEEKLY: "One snapshot every 14 days from the Monday of the earliest prediction cutoff, while the instant is still before the last prediction cutoff.",
  WEEKLY: "One snapshot every Monday 00:00 UTC on that same rule, including weeks inside a break.",
  BEFORE_EACH_MATCHDAY: "One snapshot one hour before the earliest prediction cutoff of each matchday. A matchday breaks when the next kickoff is at least three days later, or when the cluster would stretch more than three days past its first kickoff date.",
};

const PILOT_DEFINITIONS = [
  { id: "A" as const, name: "One league, one completed season", leagues: ["premier-league"], seasons: ["2022/2023"] },
  {
    id: "B" as const,
    name: "One league, three completed seasons",
    leagues: ["premier-league"],
    seasons: ["2021/2022", "2022/2023", "2023/2024"],
  },
  {
    id: "C" as const,
    name: "Five leagues, three completed seasons",
    leagues: COMPETITIONS.map((competition) => competition.key),
    seasons: ["2021/2022", "2022/2023", "2023/2024"],
  },
  {
    id: "D" as const,
    name: "Five leagues, ten completed seasons",
    leagues: COMPETITIONS.map((competition) => competition.key),
    seasons: [...HISTORICAL_SEASONS],
  },
];

export function buildStrategyReport(input: {
  fixtures: StrategyFixture[];
  research: { earlier: PilotPlayer[]; later: PilotPlayer[]; earlierCutoff: string; laterCutoff: string } | null;
  observedPagesByCompetition: ReadonlyMap<string, number>;
  localEvidence: StrategyReport["localEvidence"];
  config: StrategyReport["config"];
  tableCountsUnchanged: boolean | null;
  cutoffHours?: number;
  asOf?: string;
}): StrategyReport {
  const cutoffHours = input.cutoffHours ?? DEFAULT_CUTOFF_HOURS;
  const asOf = input.asOf ?? PLANNING_AS_OF;
  const historicalFixtures = input.fixtures.filter((fixture) => (HISTORICAL_SEASONS as readonly string[]).includes(fixture.seasonName));
  const finished = finishedInstant(historicalFixtures);
  const historicalCache = STORED_SNAPSHOTS.filter((snapshot) => snapshot.seasonName !== CURRENT_SEASON);
  const strategies = HISTORICAL_STRATEGY_IDS.map((id) => {
    const planned = planHistoricalSnapshots({ strategyId: id, fixtures: finished, cutoffHours });
    return {
      id,
      description: DESCRIPTIONS[id],
      estimate: estimateRequests({ planned, cache: historicalCache }),
      simulated: summarizeCoverage({
        fixtures: historicalFixtures,
        snapshots: planned,
        cutoffHours,
        label: "SIMULATED_ACQUISITION",
      }),
    } satisfies HistoricalStrategyReport;
  });
  const recommended = recommendHistoricalStrategy(strategies);
  const actualStoredCoverage = summarizeCoverage({
    fixtures: historicalFixtures,
    snapshots: historicalCache,
    cutoffHours,
    label: "ACTUAL_STORED_SNAPSHOTS",
  });
  const pageCeilings = defaultPageCeilings(input.observedPagesByCompetition);
  const currentFixtures = input.fixtures.filter((fixture) => fixture.seasonName === CURRENT_SEASON);
  const prospective = PROSPECTIVE_STRATEGY_IDS.map((strategyId) =>
    planProspective({ strategyId, fixtures: currentFixtures, asOf, cutoffHours, pageCeilings }),
  );
  const validationPilot = input.research
    ? buildValidationPilot({
        ...input.research,
        localPlayerMatchRows: input.localEvidence.premierLeague2022PlayerMatchRows,
        localDatedMemberships: input.localEvidence.premierLeague2022DatedMemberships,
      })
    : { status: "SOURCE_MISSING" as const, note: "The Premier League 2022/2023 research snapshots were not readable. No player was invented." };

  return {
    phase: STRATEGY_PHASE,
    providerRequests: 0,
    httpRequests: 0,
    productionTablesMutated: false,
    predictionsModified: false,
    modelsTrained: false,
    playerIngestionActivated: false,
    historicalSnapshotsEnabled: false,
    playerStatisticsFabricated: false,
    cutoffHours,
    predictionCutoffRule: "prediction_cutoff = kickoff_time - cutoff_hours. Kickoff time is not the cutoff.",
    planningAsOf: asOf,
    leagueCalendar: leagueCalendar(finished),
    historicalStrategies: strategies,
    recommendedHistoricalStrategy: recommended,
    actualStoredCoverage,
    independentlyVerifiedCoverage: {
      status: "UNVERIFIED",
      coveredFixtures: null,
      note: "No independent reference values were attached. This is not a measured coverage of zero.",
    },
    pilotScopes: PILOT_DEFINITIONS.map((scope) => pilotScope(scope, input.fixtures, recommended.id, cutoffHours, historicalCache)),
    recommendedPilot: {
      id: "B",
      reason:
        "Premier League 2021/2022 and 2022/2023 sit inside the original training window. 2023/2024 is the existing development-validation season and is not the published 2024/2025–2025/2026 holdout. One season has no later season to compare. Five leagues multiply the same unanswered membership and publication problems. The baseline and the player model must be refit on these pilot rows. Scoring the already published production artifact is not the incremental value of player features.",
    },
    validationPilot,
    prospective,
    prospectivePageCeilings: pageCeilings,
    recommendedProspectiveStrategy: recommendProspectiveStrategy(prospective),
    prospectiveExecutionPlan: EXECUTION_PLAN,
    provenancePolicy: {
      productionFunction: "playerSnapshotUsableBeforeCutoff",
      productionFunctionModified: false,
      rules: PROSPECTIVE_POLICY_RULES,
    },
    featureCatalog: buildFeatureCatalog(),
    config: input.config,
    localEvidence: input.localEvidence,
    tableCountsUnchanged: input.tableCountsUnchanged,
  };
}

export function recommendHistoricalStrategy(strategies: readonly HistoricalStrategyReport[]): { id: HistoricalStrategyId; rule: string } {
  const fresh = strategies.filter((strategy) => meets(strategy, 99, 95, 7, 5));
  if (fresh.length > 0) {
    return {
      id: cheapest(fresh).id,
      rule: "Cheapest strategy whose simulated finished coverage is at least 99 percent, early-season coverage is at least 95 percent, and at most 5 percent of covered matches are older than 7 days.",
    };
  }
  const twoWeeks = strategies.filter((strategy) => meets(strategy, 99, 95, 14, 5));
  if (twoWeeks.length > 0) {
    return {
      id: cheapest(twoWeeks).id,
      rule: "No strategy kept at least 95 percent of covered matches inside 7 days. This is the cheapest strategy that keeps at most 5 percent older than 14 days, with the same coverage bars.",
    };
  }
  const covered = strategies.filter((strategy) => (strategy.simulated.finished.coveredPercentage ?? 0) >= 99 && (strategy.simulated.finished.earlySeasonCoveredPercentage ?? 0) >= 95);
  const pool = covered.length > 0 ? covered : [...strategies];
  const sorted = [...pool].sort((left, right) => {
    const age = (left.simulated.finished.olderThan14DaysPercentage ?? 100) - (right.simulated.finished.olderThan14DaysPercentage ?? 100);
    if (age !== 0) {
      return age;
    }
    return left.estimate.newSuccessfulRequests - right.estimate.newSuccessfulRequests;
  });
  const selected = sorted[0];
  if (!selected) {
    return { id: "WEEKLY", rule: "No strategy was available." };
  }
  return {
    id: selected.id,
    rule: "No strategy met the 14-day bar. The selection minimizes the share of covered matches older than 14 days, then the new request count.",
  };
}

export function recommendProspectiveStrategy(plans: readonly ProspectivePlan[]): { id: ProspectiveStrategyId; rule: string } {
  if (plans.every((plan) => plan.remainingFixtures === 0)) {
    return { id: "FIXTURE_AWARE", rule: "No remaining fixture has a prediction cutoff after the planning instant. No refresh is required." };
  }
  const fresh = plans.filter((plan) => plan.uncoveredRemainingFixtures === 0 && plan.maximumAgeDays !== null && plan.maximumAgeDays <= 7);
  if (fresh.length > 0) {
    const selected = [...fresh].sort((left, right) => left.ceilingSuccessfulRequests - right.ceilingSuccessfulRequests || left.refreshes - right.refreshes)[0];
    return {
      id: selected?.strategyId ?? "FIXTURE_AWARE",
      rule: "Lowest ceiling among strategies that cover every remaining prediction cutoff with a snapshot at most 7 days old. Blank weeks are not a reason to refresh.",
    };
  }
  const selected = [...plans].sort((left, right) => {
    const uncovered = left.uncoveredRemainingFixtures - right.uncoveredRemainingFixtures;
    if (uncovered !== 0) {
      return uncovered;
    }
    const age = (left.maximumAgeDays ?? Number.POSITIVE_INFINITY) - (right.maximumAgeDays ?? Number.POSITIVE_INFINITY);
    if (age !== 0) {
      return age;
    }
    return left.ceilingSuccessfulRequests - right.ceilingSuccessfulRequests;
  })[0];
  return {
    id: selected?.strategyId ?? "FIXTURE_AWARE",
    rule: "No strategy covered every remaining cutoff inside 7 days. The selection minimizes uncovered fixtures, then maximum age, then the ceiling.",
  };
}

function meets(strategy: HistoricalStrategyReport, coverage: number, early: number, ageDays: number, ageShare: number): boolean {
  const finished = strategy.simulated.finished;
  const older = ageDays === 7 ? finished.olderThan7DaysPercentage : finished.olderThan14DaysPercentage;
  return (finished.coveredPercentage ?? 0) >= coverage && (finished.earlySeasonCoveredPercentage ?? 0) >= early && (older ?? 100) <= ageShare;
}

function cheapest(strategies: readonly HistoricalStrategyReport[]): HistoricalStrategyReport {
  return [...strategies].sort((left, right) => left.estimate.newSuccessfulRequests - right.estimate.newSuccessfulRequests || left.id.localeCompare(right.id))[0] ?? strategies[0]!;
}

function leagueCalendar(finished: StrategyFixture[]): LeagueCalendar[] {
  const groups = groupByLeagueSeason(finished);
  return COMPETITIONS.map((competition) => {
    const seasons = [...groups.entries()].filter(([key]) => key.startsWith(`${competition.key}|`));
    const fixtures = seasons.flatMap(([, rows]) => rows);
    const matchdays = seasons.map(([, rows]) => matchdayClusters(rows).length);
    const dates = new Set(fixtures.map((fixture) => fixture.kickoffTime.slice(0, 10)));
    return {
      competitionKey: competition.key,
      competitionName: competition.name,
      seasons: seasons.length,
      finishedMatches: fixtures.length,
      matchdayClusters: matchdays.reduce((sum, count) => sum + count, 0),
      minimumMatchdaysInASeason: matchdays.length === 0 ? null : Math.min(...matchdays),
      maximumMatchdaysInASeason: matchdays.length === 0 ? null : Math.max(...matchdays),
      distinctKickoffDates: dates.size,
    };
  });
}

function pilotScope(
  scope: (typeof PILOT_DEFINITIONS)[number],
  fixtures: StrategyFixture[],
  strategyId: HistoricalStrategyId,
  cutoffHours: number,
  cache: typeof STORED_SNAPSHOTS,
): PilotScopeReport {
  const leagues = new Set<string>(scope.leagues);
  const seasons = new Set<string>(scope.seasons);
  const subset = fixtures.filter((fixture) => leagues.has(fixture.competitionKey) && seasons.has(fixture.seasonName));
  const finished = finishedInstant(subset);
  const planned: PlannedSnapshot[] = planHistoricalSnapshots({ strategyId, fixtures: finished, cutoffHours });
  const estimate = estimateRequests({ planned, cache });
  const coverage = summarizeCoverage({ fixtures: subset, snapshots: planned, cutoffHours, label: "SIMULATED_ACQUISITION" });
  const train = countSeasons(finished, ORIGINAL_TRAIN_SEASONS);
  const validation = countSeasons(finished, [EXPOSED_DEVELOPMENT_VALIDATION_SEASON]);
  const holdout = countSeasons(finished, EXPOSED_HOLDOUT_SEASONS);
  return {
    id: scope.id,
    name: scope.name,
    leagues: scope.leagues,
    seasons: scope.seasons,
    finishedMatches: finished.length,
    recommendedStrategy: strategyId,
    potentialCoveredFixtures: coverage.finished.covered,
    uncoveredFixtures: coverage.finished.uncovered,
    requiredSnapshots: estimate.snapshots,
    newSuccessfulRequests: estimate.newSuccessfulRequests,
    maximumHttpAttemptsIncludingOneRetry: estimate.maximumHttpAttemptsIncludingOneRetry,
    cachedPagesReused: estimate.cachedPagesReused,
    storedSnapshotsInScopeButNotOnThisGrid: estimate.storedSnapshotsNotOnThisGrid.filter((snapshot) => seasons.has(snapshot.seasonName) && leagues.has(snapshot.competitionKey)).length,
    storageBytesForNewPages: estimate.storageBytesForNewPages,
    trainingMatches: train,
    exposedDevelopmentValidationMatches: validation,
    exposedHoldoutMatches: holdout,
    untouchedTestMatches: null,
    limitations: pilotLimitations(scope.id),
  };
}

function countSeasons(fixtures: StrategyFixture[], seasons: readonly string[]): number {
  const allowed = new Set<string>(seasons);
  return fixtures.filter((fixture) => allowed.has(fixture.seasonName)).length;
}

function pilotLimitations(id: PilotScopeReport["id"]): string[] {
  const common = [
    "Publication time is unverified, so a retrospective fit is not a pre-match production result.",
    "Dated membership is unverified. A club id on the snapshot is not enough to assign season totals.",
    "Player statistics inside one snapshot do not change between matches. The model sees a step function, not a match-by-match update.",
    "2024/2025 and 2025/2026 are not an untouched test. This pilot does not score them as one.",
  ];
  if (id === "A") {
    return ["One season cannot support a later-season comparison.", ...common];
  }
  if (id === "B") {
    return [
      "2023/2024 was already used as development validation for team features. A lift there is a retrospective comparison, not independent confirmation.",
      "The result is one league. It does not show that the same features help in Spain, Italy, Germany, or France.",
      ...common,
    ];
  }
  if (id === "C") {
    return ["Five leagues cost about five times the Premier League pilot before a single-league signal exists.", ...common];
  }
  return [
    "This scope includes the published 2024/2025 and 2025/2026 evaluations. Using them as a test would repeat an already inspected holdout.",
    ...common,
  ];
}

const EXECUTION_PLAN = [
  "Do not enable config/current-season.json playerIngestion. pnpm daily must keep reporting zero player provider requests.",
  "Do not set historicalSnapshots to true.",
  "A future refresh requires a separate command, --execute, an explicit league and season list, and --budget equal to that run's ceiling of successful requests.",
  "The HTTP cap is twice that budget when retries are pinned at one. The configured maxRetries of 3 is not the cap.",
  "Request every required page. A matching checksum on page 1 does not show that later pages are unchanged, and this plan does not skip them on that basis.",
  "A completed page is not requested again for the same checksum. A changed checksum is a new immutable raw row.",
  "A postponed or rescheduled kickoff invalidates the previous plan. Build the plan again from the stored kickoff. Do not reuse the old cutoff.",
  "Weeks with no remaining prediction cutoff are not refreshed.",
  "This phase does not implement that command and does not authorize a budget.",
];

export function assertNoProviderCall(report: StrategyReport): void {
  if (report.providerRequests !== 0 || report.httpRequests !== 0 || report.modelsTrained || report.predictionsModified || report.playerStatisticsFabricated) {
    throw new Error("The strategy report recorded a provider call, a model, or fabricated player statistics.");
  }
}
