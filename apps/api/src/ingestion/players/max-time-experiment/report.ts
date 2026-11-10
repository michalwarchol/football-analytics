import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MaxTimeComparison } from "./compare.js";
import {
  CURRENT_OBSERVATION_COLLECTION_DATE,
  CUTOFF_A,
  CUTOFF_B,
  FOOTYSTATS_MAX_TIME_FORMAT,
  maxTimeQueryValue,
} from "./format.js";
import { MAX_TIME_EXPERIMENT_BUDGET, stockClientEnforcesHttpBudget } from "./budget.js";
import type { PaginationPlan, PlannedPageRequest } from "./pagination-plan.js";
import { assignResearchTrust, type TrustAssignment } from "./trust.js";
import type { ExperimentSnapshot, SeasonResolution, StoredCurrentObservation, ValidationCheck } from "./types.js";

export interface ExecutionSummary {
  attempted: boolean;
  pagesRequested: Array<{ label: "A" | "B"; page: number; seasonId: string; maxTimeParameter: string }>;
  pagesSkippedBecauseStored: Array<{ label: "A" | "B"; page: number; seasonId: string; maxTimeParameter: string }>;
  providerRequests: number;
  httpRequests: number;
  requestError: string | null;
  refreshCompletedPages: false;
  reusedStoredResponses: number;
}

export interface ExperimentPhases {
  preExecutionPlan: PaginationPlan;
  executionSummary: ExecutionSummary;
  postExecutionState: PaginationPlan;
}

export interface StoredObservationSummary {
  collectionDate: StoredCurrentObservation["collectionDate"];
  playersOnCollectionDate: number;
  playersFromOtherObservationDates: number;
  otherProvenanceRowsLeftUntouched: number;
  reclassifiedCurrentObservations: 0;
  timestampRewrites: 0;
  provenance: "CURRENT_OBSERVATION" | "RECONSTRUCTED_HISTORICAL_SNAPSHOT" | null;
  coverage: string | null;
  playerCount: number;
  fetchedAt: string | null;
  firstObservedAt: string | null;
  publishedAt: string | null;
}

export interface ExperimentRequestPlan {
  label: "A" | "B";
  method: "GET";
  path: "/league-players";
  requestedCutoff: string;
  parameters: {
    season_id: string | null;
    page: number;
    include: "stats";
    max_time: string;
  };
}

export interface MaxTimeExperimentPlan {
  provider: "footystats";
  dryRun: boolean;
  experimentExecuted: boolean;
  providerRequests: number;
  httpRequests: number;
  stockClientEnforcesBudget: false;
  season: SeasonResolution;
  page: 1;
  automaticHistoricalPages: false;
  cutoffs: Array<{ label: "A" | "B" | "C"; cutoff: string | null; source: string; maxTimeParameter: string | null }>;
  requests: ExperimentRequestPlan[];
  snapshotC: {
    providerRequest: false;
    source: "stored CURRENT_OBSERVATION";
    collectionDate: typeof CURRENT_OBSERVATION_COLLECTION_DATE;
    reclassification: "forbidden";
  };
  budget: typeof MAX_TIME_EXPERIMENT_BUDGET;
  estimatedRequestCount: {
    successfulSnapshots: number;
    httpRequestCap: number;
    maxAttemptsPerSnapshot: number;
    snapshotCRequests: 0;
  };
  maxTimeFormat: typeof FOOTYSTATS_MAX_TIME_FORMAT;
  output: {
    reportJson: string;
    reportMarkdown: string;
    rawResponses: string;
  };
  pagination: PaginationPlan;
  audit: {
    storedResponses: number;
    checksumFailures: number;
    problems: string[];
  };
  commands: {
    dryRun: "pnpm data:players:max-time";
    authorizedExperiment: "pnpm data:players:max-time -- --execute";
    authorizedCompletion: string;
  };
}

export interface MaxTimeValidationReport {
  experiment: "footystats-max-time";
  phase: "5.3B.1c";
  phases: ExperimentPhases;
  generatedAt: string;
  experimentExecuted: boolean;
  providerRequests: number;
  httpRequests: number;
  plan: MaxTimeExperimentPlan;
  requestError: string | null;
  storedCurrentObservation: StoredObservationSummary | null;
  snapshotsLoaded: Array<{ label: string; provenance: string; semantics: string; players: number; coverage: string; providerRequest: boolean }>;
  comparison: MaxTimeComparison;
  trust: {
    levels: ReturnType<typeof assignResearchTrust>["levels"];
    assignments: TrustAssignment[];
    publicationTimestampsFabricated: false;
    eligibleForTraining: false;
    eligibleForProductionPersistence: false;
  };
  dataLeakageRisks: ValidationCheck[];
  mlReadiness: {
    productionFeaturesCreated: false;
    modelsChanged: false;
    experimentalResponsesEligibleForTraining: false;
    candidates: Array<{ id: string; status: "UNVERIFIED"; reason: string }>;
  };
  successCriteria: string[];
  failureCriteria: string[];
  recommendation: string;
}

export function buildExperimentPlan(input: {
  season: SeasonResolution;
  reportDirectory: string;
  experimentDirectory: string;
  executed: boolean;
  providerRequests: number;
  httpRequests: number;
  requests?: ExperimentRequestPlan[];
  pagination?: PaginationPlan;
  audit?: MaxTimeExperimentPlan["audit"];
}): MaxTimeExperimentPlan {
  const seasonId = input.season.status === "FOUND" ? input.season.season.providerSeasonId : null;
  const requests: ExperimentRequestPlan[] = input.requests ?? [
    requestPlan("A", CUTOFF_A, seasonId, 1),
    requestPlan("B", CUTOFF_B, seasonId, 1),
  ];
  const pagination = input.pagination ?? emptyPagination(seasonId, input.experimentDirectory);
  return {
    provider: "footystats",
    dryRun: !input.executed,
    experimentExecuted: input.executed,
    providerRequests: input.providerRequests,
    httpRequests: input.httpRequests,
    stockClientEnforcesBudget: stockClientEnforcesHttpBudget(),
    season: input.season,
    page: 1,
    automaticHistoricalPages: false,
    cutoffs: [
      { label: "A", cutoff: CUTOFF_A, source: "max_time", maxTimeParameter: maxTimeQueryValue(CUTOFF_A) },
      { label: "B", cutoff: CUTOFF_B, source: "max_time", maxTimeParameter: maxTimeQueryValue(CUTOFF_B) },
      {
        label: "C",
        cutoff: null,
        source: `stored CURRENT_OBSERVATION collected on ${CURRENT_OBSERVATION_COLLECTION_DATE}`,
        maxTimeParameter: null,
      },
    ],
    requests,
    snapshotC: {
      providerRequest: false,
      source: "stored CURRENT_OBSERVATION",
      collectionDate: CURRENT_OBSERVATION_COLLECTION_DATE,
      reclassification: "forbidden",
    },
    budget: MAX_TIME_EXPERIMENT_BUDGET,
    estimatedRequestCount: {
      successfulSnapshots: MAX_TIME_EXPERIMENT_BUDGET.successfulSnapshotCap,
      httpRequestCap: MAX_TIME_EXPERIMENT_BUDGET.httpRequestCap,
      maxAttemptsPerSnapshot: MAX_TIME_EXPERIMENT_BUDGET.maxAttemptsPerSnapshot,
      snapshotCRequests: 0,
    },
    maxTimeFormat: FOOTYSTATS_MAX_TIME_FORMAT,
    output: {
      reportJson: path.join(input.reportDirectory, "max-time-validation.json"),
      reportMarkdown: path.join(input.reportDirectory, "max-time-validation.md"),
      rawResponses: input.experimentDirectory,
    },
    pagination,
    audit: input.audit ?? { storedResponses: 0, checksumFailures: 0, problems: [] },
    commands: {
      dryRun: "pnpm data:players:max-time",
      authorizedExperiment: "pnpm data:players:max-time -- --execute",
      authorizedCompletion:
        pagination.newSuccessfulRequestsRequired === 0
          ? "stored pages are complete; a further --complete-pages run requests 0 pages"
          : `pnpm data:players:max-time -- --execute --complete-pages --budget ${pagination.newSuccessfulRequestsRequired}`,
    },
  };
}

export function buildValidationReport(input: {
  generatedAt: string;
  executed: boolean;
  providerRequests: number;
  httpRequests: number;
  plan: MaxTimeExperimentPlan;
  phases: ExperimentPhases;
  stored: StoredCurrentObservation | null;
  snapshots: ExperimentSnapshot[];
  comparison: MaxTimeComparison;
  requestError?: string | null;
}): MaxTimeValidationReport {
  return {
    experiment: "footystats-max-time",
    phase: "5.3B.1c",
    generatedAt: input.generatedAt,
    experimentExecuted: input.executed,
    providerRequests: input.providerRequests,
    httpRequests: input.httpRequests,
    plan: input.plan,
    phases: input.phases,
    requestError: input.requestError ?? null,
    storedCurrentObservation: summarizeStored(input.stored),
    snapshotsLoaded: input.snapshots.map((snapshot) => ({
      label: snapshot.label,
      provenance: snapshot.provenance,
      semantics: snapshot.semantics,
      players: snapshot.players.length,
      coverage: snapshot.coverage,
      providerRequest: snapshot.providerRequest,
    })),
    comparison: input.comparison,
    trust: assignResearchTrust({
      snapshots: input.snapshots,
      checks: input.comparison.checks,
      completeSeasonCoverage: input.comparison.completeSeasonCoverage,
      publishedBeforeCutoff: input.comparison.publishedBeforeCutoff,
    }),
    dataLeakageRisks: leakageRisks(input.executed, input.comparison),
    mlReadiness: {
      productionFeaturesCreated: false,
      modelsChanged: false,
      experimentalResponsesEligibleForTraining: false,
      candidates: [
        candidate("player_appearances_before_kickoff", "Appearances from a max_time page are not a pre-match feature until publication before kickoff is shown."),
        candidate("minutes_played_before_kickoff", "Minutes from a reconstructed snapshot can still include matches after the cutoff."),
        candidate("prior_goals", "Season goal totals are cumulative and are not usable before a kickoff without a verified as-of time."),
        candidate("prior_assists", "Season assist totals have the same cutoff problem as goals."),
        candidate("recent_participation", "last_match_timestamp is a provider field, not proof of the matches that were published at the cutoff."),
        candidate("team_level_aggregates", "Summing page-1 players would both leak and drop everyone on later pages."),
      ],
    },
    successCriteria: [
      "A and B are stored outside production player tables as reconstructed, unverified responses.",
      "Snapshot C remains CURRENT_OBSERVATION. firstObservedAt and publishedAt are not rewritten.",
      "The run stays within 2 successful page-1 snapshots and 4 HTTP requests, including retries.",
      "Paired cumulative totals do not decrease, last_match_timestamp is not after the requested cutoff, and no supplied transfer appears early.",
      "Provider player ids are unique. The pager agrees with page 1.",
      "A result that only excludes later matches stays short of PASS for publication. published_before_cutoff requires a provider publication time strictly before the cutoff.",
    ],
    failureCriteria: [
      "A cumulative total falls between an earlier and a later cutoff.",
      "A returned last_match_timestamp is after the requested cutoff.",
      "A destination club id appears before the supplied transfer time.",
      "Player ids are missing, duplicated, or inconsistent.",
      "The pager contradicts the requested page or the row count.",
      "The HTTP cap or the successful-snapshot cap would be exceeded.",
      "PlayerSeasonStatistics, current provenance, firstObservedAt, or publishedAt would be changed.",
      "A reconstructed response is labeled verified historical data.",
    ],
    recommendation: recommendationFor(input),
  };
}

export function renderMaxTimeReport(report: MaxTimeValidationReport): string {
  const lines = [
    "# FootyStats max_time validation",
    "",
    `Executed: ${String(report.experimentExecuted)}. Provider requests: ${report.providerRequests}. HTTP requests, including retries: ${report.httpRequests}.`,
    "",
    "## Cutoffs",
    "",
    ...report.plan.cutoffs.map((cutoff) => `- ${cutoff.label}: ${cutoff.source}. Parameter: ${cutoff.maxTimeParameter ?? "none"}.`),
    "",
    `Page: ${report.plan.page}. Automatic historical pages: ${String(report.plan.automaticHistoricalPages)}.`,
    `Season: ${seasonLine(report.plan.season)}.`,
    `Stored responses reused: ${report.phases.executionSummary.reusedStoredResponses}. Checksum failures: ${report.plan.audit.checksumFailures}.`,
    `Post-execution missing pages: ${missingPageList(report.phases.postExecutionState)}.`,
    `New successful requests required: ${report.phases.postExecutionState.newSuccessfulRequestsRequired}. Maximum HTTP attempts, including retries: ${report.phases.postExecutionState.maxHttpAttemptsIncludingRetries}.`,
    "",
    "## Pre-execution plan",
    "",
    `Missing pages: ${missingPageList(report.phases.preExecutionPlan)}.`,
    `New successful requests required: ${report.phases.preExecutionPlan.newSuccessfulRequestsRequired}.`,
    "",
    "## Execution",
    "",
    `Attempted: ${String(report.phases.executionSummary.attempted)}. Provider requests: ${report.phases.executionSummary.providerRequests}. HTTP requests, including retries: ${report.phases.executionSummary.httpRequests}.`,
    `Pages requested: ${report.phases.executionSummary.pagesRequested.map((page) => `${page.label} page ${page.page}`).join(", ") || "none"}.`,
    `Completed pages skipped: ${report.phases.executionSummary.pagesSkippedBecauseStored.map((page) => `${page.label} page ${page.page}`).join(", ") || "none"}.`,
    `Completed pages refreshed: ${String(report.phases.executionSummary.refreshCompletedPages)}.`,
    "",
    "## Post-execution state",
    "",
    `Missing pages: ${missingPageList(report.phases.postExecutionState)}.`,
    `Stored pages: ${report.phases.postExecutionState.availableResponses.length}.`,
    `Applicable completion budget: ${report.phases.postExecutionState.applicableBudget.successfulRequestCap} successful requests, ${report.phases.postExecutionState.applicableBudget.httpRequestCap} HTTP attempts. Configured: ${String(report.phases.postExecutionState.applicableBudget.configured)}. Exceeds budget: ${String(report.phases.postExecutionState.applicableBudget.exceedsBudget)}.`,
    `Page-1 cap: ${report.plan.budget.successfulSnapshotCap} successful snapshots, ${report.plan.budget.maxAttemptsPerSnapshot} attempts each, ${report.plan.budget.httpRequestCap} HTTP requests.`,
    `The stock FootyStats client enforces that budget: ${String(report.plan.stockClientEnforcesBudget)}.`,
    "",
    "## Comparison",
    "",
    storedLine(report),
    `Players compared: ${report.comparison.playersCompared}. Matching provider player ids: ${report.comparison.matchingPlayerIds.length}. Complete season coverage: ${String(report.comparison.completeSeasonCoverage)}. Absences inferred from page 1: ${String(report.comparison.absencesInferred)}.`,
    `Later-match exclusion: ${report.comparison.laterMatchExclusion}. Published before cutoff: ${report.comparison.publishedBeforeCutoff}. Historical reconstruction confidence: ${report.comparison.historicalReconstructionConfidence}.`,
    "",
    ...report.comparison.checks.map((item) => `- ${item.id}: ${item.status} (${item.count}). ${item.detail}`),
    "",
    "## Limitations",
    "",
    `Pagination: ${report.comparison.paginationLimitations.join("; ") || "none recorded"}.`,
    statisticalSummary(report),
    `Chronological inconsistencies: ${report.comparison.chronologicalInconsistencies.length}.`,
    `Transfer inconsistencies: ${report.comparison.transferInconsistencies.length}.`,
    `Missing fields: ${report.comparison.missingFields.join(", ") || "see missing_fields"}.`,
    "",
    "## Leakage and future features",
    "",
    ...report.dataLeakageRisks.map((risk) => `- ${risk.id}: ${risk.status}. ${risk.detail}`),
    "",
    "No production pre-match feature was created. Existing models were not changed. Experimental responses are not training data.",
    "",
    "## Commands",
    "",
    `- Dry run: \`${report.plan.commands.dryRun}\``,
    `- Authorized page-1 reuse: \`${report.plan.commands.authorizedExperiment}\``,
    `- Authorized missing pages: \`${report.plan.commands.authorizedCompletion}\``,
    "",
    ...report.trust.assignments.map(
      (assignment) =>
        `- ${assignment.label}: persisted ${assignment.persistedProvenance}; research label ${assignment.researchLabel}; contemporaneous ${String(assignment.contemporaneous)}.`,
    ),
    "",
    report.recommendation,
    "",
  ];
  return lines.join("\n");
}

export async function writeMaxTimeReport(
  report: MaxTimeValidationReport,
  directory: string,
): Promise<{ jsonPath: string; markdownPath: string }> {
  await mkdir(directory, { recursive: true });
  const jsonPath = path.join(directory, "max-time-validation.json");
  const markdownPath = path.join(directory, "max-time-validation.md");
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(markdownPath, renderMaxTimeReport(report), "utf8");
  return { jsonPath, markdownPath };
}

export function reportPhaseProblems(phases: ExperimentPhases): string[] {
  const problems: string[] = [];
  if (phases.executionSummary.refreshCompletedPages !== false || phases.postExecutionState.scope.refreshCompletedPages !== false) {
    problems.push("Completed pages are marked for refresh.");
  }
  const stored = new Set(phases.postExecutionState.availableResponses.map((page) => `${page.label}:${page.page}:${page.maxTimeParameter}`));
  for (const missing of phases.postExecutionState.missingPages) {
    if (stored.has(`${missing.label}:${missing.page}:${missing.maxTimeParameter}`)) {
      problems.push(`${missing.label} page ${missing.page} is stored and still listed as missing.`);
    }
  }
  const requested = new Set(phases.executionSummary.pagesRequested.map((page) => `${page.label}:${page.page}:${page.maxTimeParameter}`));
  for (const skipped of phases.executionSummary.pagesSkippedBecauseStored) {
    if (requested.has(`${skipped.label}:${skipped.page}:${skipped.maxTimeParameter}`)) {
      problems.push(`${skipped.label} page ${skipped.page} was both skipped and requested.`);
    }
  }
  const stillMissing = phases.postExecutionState.missingPages.filter((page) =>
    phases.preExecutionPlan.missingPages.some((prior) => prior.label === page.label && prior.page === page.page && prior.maxTimeParameter === page.maxTimeParameter) &&
    phases.executionSummary.pagesRequested.some((prior) => prior.label === page.label && prior.page === page.page && prior.maxTimeParameter === page.maxTimeParameter),
  );
  if (phases.executionSummary.requestError === null && stillMissing.length > 0) {
    problems.push("A page requested in this run is still missing.");
  }
  return problems;
}

function recommendationFor(input: {
  executed: boolean;
  phases: ExperimentPhases;
}): string {
  if (input.executed) {
    return "Review the check statuses before any further historical player import. Do not enable historicalSnapshots, and do not train on these files, while published_before_cutoff is not PASS.";
  }
  if (input.phases.postExecutionState.missingPages.length === 0 && input.phases.postExecutionState.availableResponses.length > 0 && input.phases.postExecutionState.blockedReason === null) {
    return "Premier League 2026/2027 max_time pages are already stored. This run sent no provider request and does not request those pages again. The responses stay reconstructed and unverified. They are not training data.";
  }
  return "The provider was not called. The next authorized step is one explicit execution for Premier League 2026/2027 page 1 at the two cutoffs. Do not import further historical player snapshots until that comparison has been reviewed.";
}

function missingPageList(plan: PaginationPlan): string {
  return plan.missingPages.map((page) => `${page.label} page ${page.page}`).join(", ") || "none";
}

function requestPlan(label: "A" | "B", cutoff: string, seasonId: string | null, page: number): ExperimentRequestPlan {
  return {
    label,
    method: "GET",
    path: "/league-players",
    requestedCutoff: cutoff,
    parameters: {
      season_id: seasonId,
      page,
      include: "stats",
      max_time: maxTimeQueryValue(cutoff),
    },
  };
}

export function requestPlanFromPage(page: PlannedPageRequest): ExperimentRequestPlan {
  return requestPlan(page.label, page.requestedCutoff, page.seasonId, page.page);
}

function statisticalSummary(report: MaxTimeValidationReport): string {
  const summary = report.comparison.statisticalSummary;
  const fields = Object.entries(summary.changesByField)
    .map(([field, count]) => `${field} ${count}`)
    .join(", ");
  return [
    `Players compared: ${summary.playersCompared}.`,
    `Players with changed statistics: ${summary.playersWithChangedStatistics}.`,
    `Players with unchanged statistics: ${summary.playersWithUnchangedStatistics}.`,
    `Players excluded because of missing values: ${summary.playersExcludedForMissingValues}.`,
    `Players with at least one uncompared field: ${summary.playersWithUncomparedFields}.`,
    `Players without appearances: ${summary.playersWithoutAppearances}.`,
    `Players absent from at least one snapshot: ${summary.playersAbsentFromAtLeastOneSnapshot}.`,
    `Total individual field changes across snapshot pairs: ${summary.totalFieldChanges}.`,
    `Changes by statistical field: ${fields || "none"}.`,
    `Examples returned: ${summary.examplesReturned}. Example list truncated: ${String(summary.examplesTruncated)}.`,
  ].join(" ");
}

function emptyPagination(seasonId: string | null, experimentDirectory: string): PaginationPlan {
  void experimentDirectory;
  return {
    scope: {
      competitionName: "Premier League",
      country: "England",
      seasonName: "2026/2027",
      providerSeasonId: seasonId,
      automaticExpansion: false,
      refreshCompletedPages: false,
    },
    availableResponses: [],
    missingPages: [],
    newSuccessfulRequestsRequired: 2,
    maxAttemptsPerRequest: 2,
    maxHttpAttemptsIncludingRetries: 4,
    applicableBudget: {
      successfulRequestCap: 2,
      maxAttemptsPerRequest: 2,
      httpRequestCap: 4,
      configured: false,
      exceedsBudget: false,
      refreshCompletedPages: false,
    },
    blockedReason: null,
    laterPagesDiscovered: false,
    expectedRawPattern: "{A|B}-{max_time}-page{n}-{sha256}.json",
  };
}

function storedLine(report: MaxTimeValidationReport): string {
  const stored = report.storedCurrentObservation;
  if (!stored) {
    return "Stored snapshot C was not loaded.";
  }
  return `Stored snapshot C: ${stored.playerCount} players, provenance ${stored.provenance ?? "none"}, coverage ${stored.coverage ?? "none"}, fetched ${stored.fetchedAt ?? "unknown"}, publishedAt ${stored.publishedAt ?? "null"}. Reclassified rows: ${stored.reclassifiedCurrentObservations}. Timestamp rewrites: ${stored.timestampRewrites}.`;
}

function seasonLine(season: SeasonResolution): string {
  if (season.status === "FOUND") {
    return `${season.season.competitionName} ${season.season.seasonName} (${season.season.country}), provider season ${season.season.providerSeasonId}`;
  }
  return `${season.status}: ${season.reason}`;
}

function leakageRisks(executed: boolean, comparison: MaxTimeComparison): ValidationCheck[] {
  return [
    {
      id: "current_observation_is_not_historical",
      status: "UNVERIFIED",
      count: 0,
      examples: [],
      detail: "Snapshot C stays CURRENT_OBSERVATION. This experiment does not turn it into a pre-match feature.",
    },
    {
      id: "reconstructed_snapshot_is_not_publication",
      status: comparison.publishedBeforeCutoff,
      count: 0,
      examples: [],
      detail: "A max_time body can exclude later matches and still have been generated after the cutoff.",
    },
    {
      id: "page_1_is_not_a_season_population",
      status: comparison.completeSeasonCoverage ? "PASS" : "PARTIAL",
      count: comparison.paginationLimitations.length,
      examples: comparison.paginationLimitations.slice(0, 20),
      detail: "Players missing from page 1 stay missing. Pagination order is not assumed to be stable.",
    },
    {
      id: "experimental_responses_are_not_training_data",
      status: "PASS",
      count: 0,
      examples: [],
      detail: "Responses are written only as experiment files. PlayerSeasonStatistics is not updated, and the training pipeline does not read this directory.",
    },
    {
      id: "unchanged_totals_may_copy_the_current_season",
      status: executed ? statusOr(comparison, "statistics_unchanged_across_cutoffs") : "UNVERIFIED",
      count: 0,
      examples: [],
      detail: "Identical totals across an early cutoff and the current observation are a leakage risk until the season's later matches are accounted for.",
    },
  ];
}

function statusOr(comparison: MaxTimeComparison, id: string): ValidationCheck["status"] {
  return comparison.checks.find((item) => item.id === id)?.status ?? "UNVERIFIED";
}

function candidate(id: string, reason: string): { id: string; status: "UNVERIFIED"; reason: string } {
  return { id, status: "UNVERIFIED", reason };
}

function summarizeStored(stored: StoredCurrentObservation | null): StoredObservationSummary | null {
  if (!stored) {
    return null;
  }
  return {
    collectionDate: stored.collectionDate,
    playersOnCollectionDate: stored.playersOnCollectionDate,
    playersFromOtherObservationDates: stored.playersFromOtherObservationDates,
    otherProvenanceRowsLeftUntouched: stored.otherProvenanceRowsLeftUntouched,
    reclassifiedCurrentObservations: 0,
    timestampRewrites: 0,
    provenance: stored.snapshot?.provenance ?? null,
    coverage: stored.snapshot?.coverage ?? null,
    playerCount: stored.snapshot?.players.length ?? 0,
    fetchedAt: stored.snapshot?.fetchedAt ?? null,
    firstObservedAt: stored.snapshot?.firstObservedAt ?? null,
    publishedAt: stored.snapshot?.publishedAt ?? null,
  };
}
