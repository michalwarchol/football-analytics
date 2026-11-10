import path from "node:path";
import { compareMaxTimeSnapshots } from "./compare.js";
import type { ExperimentInventory } from "./inventory.js";
import { planHistoricalPages, type PaginationPlan, type PlannedPageRequest } from "./pagination-plan.js";
import { maxTimeQueryValue } from "./format.js";
import type { MatchLevelEvidence } from "./historical-evidence.js";
import { snapshotFromLeaguePlayersPages, type ProviderPlayerPage } from "./parse.js";
import {
  HISTORICAL_COMPLETION_CEILING,
  HISTORICAL_EXPERIMENT_KEY,
  HISTORICAL_PAGE_ONE_CEILING,
  HISTORICAL_REPORT_STEM,
  PREMIER_LEAGUE_2022_SCOPE,
  type ExperimentScope,
} from "./scope.js";
import type { SeasonFixture, SeasonResolution, SnapshotCoverage, ValidationCheck, ValidationStatus } from "./types.js";
import type { StatisticalSummary } from "./statistics.js";

export const HISTORICAL_DRY_RUN_COMMAND =
  "pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z";

export const HISTORICAL_EXECUTE_COMMAND =
  "pnpm data:players:max-time -- --season 2022/2023 --cutoff-a 2022-10-01T00:00:00.000Z --cutoff-b 2023-03-01T00:00:00.000Z --execute --authorize-historical --budget 2";

export interface CutoffWindow {
  label: "A" | "B";
  cutoff: string;
  maxTimeParameter: string;
  fixturesBefore: number;
  fixturesAtOrAfter: number;
  insideSeason: boolean;
}

export interface CutoffValidation {
  status: "PASS" | "FAIL" | "UNVERIFIED";
  executionBlocked: boolean;
  reason: string | null;
  firstKickoff: string | null;
  lastKickoff: string | null;
  windows: CutoffWindow[];
}

export interface AcquisitionEstimate {
  id: "A_MAX_TIME_SNAPSHOTS" | "B_MATCH_APPEARANCES" | "C_HYBRID";
  successfulRequests: number | null;
  httpAttemptsIncludingRetries: number | null;
  storageBytes: number | null;
  coverage: string;
  qualityRisks: string[];
  leakageRisks: string[];
  caching: string;
  refresh: string;
  preparation: string;
}

export interface HistoricalExecutionAccount {
  plannedBeforeExecution: PlannedPageRequest[];
  requestsExecuted: number;
  httpRequests: number;
  responsesSavedThisRun: number;
  responsesValidated: number;
  responsesReusedFromCache: number;
  responsesRejectedByValidation: number;
  requestsRequiredForPageOneCompletion: number;
  requestsRequiredForDiscoveredPages: number;
  invalidResponsesCountedAsCached: 0;
}

export interface HistoricalSnapshotSummary {
  label: "A" | "B";
  playerCount: number;
  coverage: SnapshotCoverage;
  maxPage: number | null;
  totalResults: number | null;
  returnedCount: number | null;
  pagesLoaded: number[];
  requestedCutoff: string | null;
  maxTimeParameter: string | null;
  publishedAt: null;
  provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
  semantics: "UNVERIFIED";
}

export interface HistoricalPageComparison {
  snapshots: HistoricalSnapshotSummary[];
  matchingProviderPlayerIds: string[];
  statisticalSummary: StatisticalSummary;
  statisticalChanges: string[];
  checks: ValidationCheck[];
  missingFields: string[];
  paginationLimitations: string[];
  laterMatchExclusion: ValidationStatus;
  publishedBeforeCutoff: ValidationStatus;
  historicalReconstructionConfidence: ValidationStatus;
  completeSeasonCoverage: boolean;
  contemporaneousObservation: false;
  eligibleForTraining: false;
  publicationTimestampPresent: false;
  pageOneIsSeasonPopulation: false;
}

export interface HistoricalSeasonPlan {
  experiment: "footystats-max-time-historical";
  phase: "5.3B.1c";
  dryRun: boolean;
  executed: boolean;
  providerRequests: number;
  httpRequests: number;
  executionAuthorized: boolean;
  executionBlocked: boolean;
  blockedReason: string | null;
  competition: {
    name: "Premier League";
    country: "England";
    seasonName: string;
  };
  season: SeasonResolution;
  manifestProviderSeasonId: string | null;
  seasonIdAgreement: "MATCH" | "DATABASE_ONLY" | "MANIFEST_ONLY" | "CONFLICT" | "MISSING";
  cutoffs: CutoffValidation;
  pagination: PaginationPlan;
  paginationUncertainty: string;
  plannedPageOneRequests: PlannedPageRequest[];
  maximumSuccessfulRequests: number;
  maximumHttpAttemptsIncludingRetries: number;
  completionCeiling: typeof HISTORICAL_COMPLETION_CEILING;
  cachedResponses: PaginationPlan["availableResponses"];
  execution: HistoricalExecutionAccount;
  pageComparison: HistoricalPageComparison | null;
  protectedExperimentResponsesReused: 0;
  output: {
    reportJson: string;
    reportMarkdown: string;
    rawResponses: string;
  };
  evidence: MatchLevelEvidence;
  pointInTime: Array<{ id: string; status: ValidationStatus | "NOT_RUN"; detail: string }>;
  provenance: {
    persistedLabel: "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
    chronologicallyValidatedLabel: "CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION";
    contemporaneousLabel: "VERIFIED_CONTEMPORANEOUS_OBSERVATION";
    publicationTimestampsFabricated: false;
    reconstructedEqualsContemporaneous: false;
    eligibleForTraining: false;
    eligibleForProductionPersistence: false;
  };
  researchDataset: {
    proposedDirectory: string;
    created: false;
    automaticTrainingEligibility: false;
    prospectivePredictionsModified: false;
  };
  acquisition: AcquisitionEstimate[];
  recommendation: "C_HYBRID";
  commands: {
    dryRun: typeof HISTORICAL_DRY_RUN_COMMAND;
    authorizedPageOne: typeof HISTORICAL_EXECUTE_COMMAND;
  };
  futureLeakage: {
    endOfSeasonTotalUsableAsPrematchFeature: false;
    fixtureKickoffIsPlayerParticipation: false;
    currentClubIsHistoricalMembership: false;
    matchesAtOrAfterCutoffA: number;
    matchesAtOrAfterCutoffB: number;
  };
}

export function validateHistoricalCutoffs(input: {
  scope: ExperimentScope;
  fixtures: Array<Pick<SeasonFixture, "kickoffTime">>;
}): CutoffValidation {
  const ordered = [...input.fixtures].sort((left, right) => left.kickoffTime.localeCompare(right.kickoffTime));
  const first = ordered[0]?.kickoffTime ?? null;
  const last = ordered.at(-1)?.kickoffTime ?? null;
  const windows = (["A", "B"] as const).map((label) => {
    const cutoff = label === "A" ? input.scope.cutoffA : input.scope.cutoffB;
    return {
      label,
      cutoff,
      maxTimeParameter: maxTimeQueryValue(cutoff),
      fixturesBefore: ordered.filter((fixture) => fixture.kickoffTime < cutoff).length,
      fixturesAtOrAfter: ordered.filter((fixture) => fixture.kickoffTime >= cutoff).length,
      insideSeason: first !== null && last !== null && first < cutoff && cutoff < last,
    };
  });
  if (ordered.length === 0) {
    return {
      status: "UNVERIFIED",
      executionBlocked: true,
      reason: "Stored fixtures do not cover this season. A cutoff was not treated as inside the competition.",
      firstKickoff: null,
      lastKickoff: null,
      windows,
    };
  }
  if (input.scope.cutoffA >= input.scope.cutoffB) {
    return {
      status: "FAIL",
      executionBlocked: true,
      reason: "The October cutoff is not strictly before the March cutoff.",
      firstKickoff: first,
      lastKickoff: last,
      windows,
    };
  }
  if (windows.some((window) => !window.insideSeason)) {
    return {
      status: "FAIL",
      executionBlocked: true,
      reason: "A cutoff is outside the stored kickoff window. The experiment was not expanded to another competition.",
      firstKickoff: first,
      lastKickoff: last,
      windows,
    };
  }
  return {
    status: "PASS",
    executionBlocked: false,
    reason: null,
    firstKickoff: first,
    lastKickoff: last,
    windows,
  };
}

export function resolveHistoricalSeason(input: {
  database: SeasonResolution;
  manifestProviderSeasonId: string | null;
}): { season: SeasonResolution; agreement: HistoricalSeasonPlan["seasonIdAgreement"] } {
  if (input.database.status === "FOUND" && input.manifestProviderSeasonId === input.database.season.providerSeasonId) {
    return { season: input.database, agreement: "MATCH" };
  }
  if (input.database.status === "FOUND" && input.manifestProviderSeasonId === null) {
    return { season: input.database, agreement: "DATABASE_ONLY" };
  }
  if (input.database.status === "FOUND" && input.manifestProviderSeasonId !== null) {
    return {
      season: {
        status: "AMBIGUOUS",
        reason: `The database season id ${input.database.season.providerSeasonId} does not match the manifest season id ${input.manifestProviderSeasonId}.`,
      },
      agreement: "CONFLICT",
    };
  }
  if (input.manifestProviderSeasonId !== null) {
    return {
      season: {
        status: "MISSING",
        reason: "The manifest has a provider season id, and the database has no matching Premier League season. Fixtures were not checked.",
      },
      agreement: "MANIFEST_ONLY",
    };
  }
  return {
    season: input.database.status === "UNAVAILABLE" ? input.database : { status: "MISSING", reason: "Premier League 2022/2023 was not found in the database or the manifest." },
    agreement: "MISSING",
  };
}

export function providerSeasonIdFromManifest(
  manifest: {
    competitions: Array<{ name: string; country: string | null; seasons: Array<{ name: string; providerSeasonId: string | null }> }>;
  },
  scope: ExperimentScope,
): string | null {
  const competitions = manifest.competitions.filter((competition) => competition.name === scope.competitionName && competition.country === scope.country);
  if (competitions.length !== 1) {
    return null;
  }
  const seasons = competitions[0]?.seasons.filter((season) => season.name === scope.seasonName) ?? [];
  if (seasons.length !== 1) {
    return null;
  }
  const providerSeasonId = seasons[0]?.providerSeasonId ?? null;
  return providerSeasonId && providerSeasonId.length > 0 ? providerSeasonId : null;
}

export function compareAcquisitionStrategies(input: {
  leagues: number;
  completedSeasons: number;
  matchesPerLeagueSeason: number;
  observedPagesPerSnapshot: number;
  observedResponseBytes: number;
  observedResponseFiles: number;
  validationCutoffs: number;
  matchweeks: number;
  illustrativePlayersPerSeason: number;
  pageOneRequests: number;
}): AcquisitionEstimate[] {
  const leagueSeasons = input.leagues * input.completedSeasons;
  const bytesPerPage = input.observedResponseFiles > 0 ? Math.round(input.observedResponseBytes / input.observedResponseFiles) : 0;
  const sparsePages = leagueSeasons * input.validationCutoffs * input.observedPagesPerSnapshot;
  const matchweekPages = leagueSeasons * input.matchweeks * input.observedPagesPerSnapshot;
  const matchRequests = leagueSeasons * input.matchesPerLeagueSeason;
  const perPlayerPerFixture = input.illustrativePlayersPerSeason * input.matchesPerLeagueSeason * leagueSeasons;
  return [
    {
      id: "A_MAX_TIME_SNAPSHOTS",
      successfulRequests: sparsePages,
      httpAttemptsIncludingRetries: sparsePages * 2,
      storageBytes: sparsePages * bytesPerPage,
      coverage: `${input.validationCutoffs} reconstructed cutoffs for ${leagueSeasons} league-seasons, using the observed ${input.observedPagesPerSnapshot} pages per snapshot. A matchweek grid would be ${matchweekPages} successful requests. One end-of-season total is not a pre-match feature.`,
      qualityRisks: [
        "max_page is unknown until page 1 returns, so the page count is an observation from Premier League 2026/2027 and not a guarantee.",
        "Provider corrections can change a later identical request. Completed pages are not refreshed in place.",
        "Pagination order is not a player identity.",
      ],
      leakageRisks: [
        "A max_time body can exclude later matches and still have been generated after the cutoff.",
        "No provider publication time is invented.",
      ],
      caching: "Each stored season, page, and max_time checksum is reused. The six Premier League 2026/2027 responses belong to another season id and are not reused.",
      refresh: "Completed historical pages stay immutable. A correction requires a new explicit budget and a new file.",
      preparation: "Two bulk league-players snapshots per league-season. The response is still not a training row.",
    },
    {
      id: "B_MATCH_APPEARANCES",
      successfulRequests: null,
      httpAttemptsIncludingRetries: null,
      storageBytes: null,
      coverage: `Stored match payloads for the inspected season do not contain player appearances. A bulk match-detail import is unpriced because the path is unverified. One request per stored match, illustrated with ${input.matchesPerLeagueSeason} matches, would be ${matchRequests} requests. One request per player per fixture would be ${perPlayerPerFixture} and is rejected.`,
      qualityRisks: [
        "The match-detail path and lineup shape were not confirmed.",
        "A team fixture does not identify the players who appeared.",
      ],
      leakageRisks: [
        "A lineup first stored after the cutoff is not a pre-match feature.",
        "Finished-match statistics still need a publication time before they can train a production model.",
      ],
      caching: "The existing league-matches payloads are already stored and contain no player fields to reuse.",
      refresh: "Not scheduled.",
      preparation: "Requires a confirmed bulk endpoint before any request budget.",
    },
    {
      id: "C_HYBRID",
      successfulRequests: input.pageOneRequests,
      httpAttemptsIncludingRetries: input.pageOneRequests * 2,
      storageBytes: input.pageOneRequests * bytesPerPage,
      coverage: "Use stored fixtures for the kickoff window only, reuse the completed 2026/2027 experiment unchanged, and authorize two historical page-1 snapshots before any wider grid. The 300-request illustration is not authorized.",
      qualityRisks: [
        "Independent season totals stay unverified until player-match rows exist.",
        "Page 1 is not a season population until the pager is stored.",
      ],
      leakageRisks: [
        "Research rows stay ineligible for production training.",
        "Prospective predictions are not rewritten from a reconstructed snapshot.",
      ],
      caching: "Immutable experiment files, stored league-matches, and the current-season observation are reused. Nothing is refreshed automatically.",
      refresh: "Current-season observations keep their existing import. Historical pages are fetched once.",
      preparation: "An isolated research directory. PlayerSeasonStatistics and the training pipeline are not readers of that directory.",
    },
  ];
}

export function buildHistoricalSeasonPlan(input: {
  scope?: ExperimentScope;
  database: SeasonResolution;
  manifestProviderSeasonId: string | null;
  fixtures: SeasonFixture[];
  inventory: ExperimentInventory;
  evidence: MatchLevelEvidence;
  reportDirectory: string;
  experimentDirectory: string;
  protectedExperimentDirectory: string;
  observedResponseBytes: number;
  observedResponseFiles: number;
  illustrativePlayersPerSeason: number;
}): HistoricalSeasonPlan {
  const scope = input.scope ?? PREMIER_LEAGUE_2022_SCOPE;
  const resolved = resolveHistoricalSeason({
    database: input.database,
    manifestProviderSeasonId: input.manifestProviderSeasonId,
  });
  const cutoffs = validateHistoricalCutoffs({ scope, fixtures: input.fixtures });
  const seasonId = resolved.season.status === "FOUND" ? resolved.season.season.providerSeasonId : null;
  const pagination = planHistoricalPages({ inventory: input.inventory, seasonId, scope });
  const plannedPageOneRequests = pagination.missingPages.filter((page) => page.page === 1);
  const separate = directoriesAreSeparate(input.experimentDirectory, input.protectedExperimentDirectory);
  const blocked: string[] = [];
  if (!separate) {
    blocked.push("The historical experiment directory overlaps the stored 2026/2027 experiment. No file was replaced.");
  }
  if (resolved.agreement !== "MATCH" && resolved.agreement !== "DATABASE_ONLY") {
    blocked.push(resolved.season.status === "FOUND" ? "Season resolution is not usable." : resolved.season.reason);
  }
  if (cutoffs.executionBlocked) {
    blocked.push(cutoffs.reason ?? "The cutoffs are not inside the stored fixture window.");
  }
  if (pagination.blockedReason) {
    blocked.push(pagination.blockedReason);
  }
  if (plannedPageOneRequests.length > HISTORICAL_PAGE_ONE_CEILING.successfulRequests) {
    blocked.push("The page-1 plan exceeds the historical ceiling.");
  }
  const windowA = cutoffs.windows.find((window) => window.label === "A");
  const windowB = cutoffs.windows.find((window) => window.label === "B");
  const maximumSuccessfulRequests = Math.min(plannedPageOneRequests.length, HISTORICAL_PAGE_ONE_CEILING.successfulRequests);
  const storedPageOne = (["A", "B"] as const).filter((label) => pagination.availableResponses.some((page) => page.label === label && page.page === 1 && page.maxPage !== null));
  const paginationUncertainty = storedPageOne.length === 2
    ? `Page 1 is stored for both cutoffs. Later pages reported by the pager and not authorized: ${pagination.missingPages.map((page) => `${page.label} page ${page.page}`).join(", ") || "none"}. The page-1 command does not fetch them. The 2026/2027 page count is not copied into this budget.`
    : "max_page is unknown until page 1 of each cutoff is stored. Later pages are not part of the authorized command. The 2026/2027 experiment observed 3 pages, and that count is not copied into this budget.";
  const pageComparison = buildHistoricalPageComparison({
    inventory: input.inventory,
    seasonId,
    fixtures: input.fixtures,
  });
  const execution: HistoricalExecutionAccount = {
    plannedBeforeExecution: plannedPageOneRequests,
    requestsExecuted: 0,
    httpRequests: 0,
    responsesSavedThisRun: 0,
    responsesValidated: pagination.availableResponses.length,
    responsesReusedFromCache: pagination.availableResponses.length,
    responsesRejectedByValidation: input.inventory.files.filter((file) => file.problems.length > 0).length,
    requestsRequiredForPageOneCompletion: plannedPageOneRequests.length,
    requestsRequiredForDiscoveredPages: pagination.missingPages.length,
    invalidResponsesCountedAsCached: 0,
  };
  return {
    experiment: "footystats-max-time-historical",
    phase: "5.3B.1c",
    dryRun: true,
    executed: false,
    providerRequests: 0,
    httpRequests: 0,
    executionAuthorized: false,
    executionBlocked: blocked.length > 0,
    blockedReason: blocked.length > 0 ? blocked.join(" ") : null,
    competition: {
      name: scope.competitionName,
      country: scope.country,
      seasonName: scope.seasonName,
    },
    season: resolved.season,
    manifestProviderSeasonId: input.manifestProviderSeasonId,
    seasonIdAgreement: resolved.agreement,
    cutoffs,
    pagination,
    paginationUncertainty,
    plannedPageOneRequests,
    maximumSuccessfulRequests,
    maximumHttpAttemptsIncludingRetries: maximumSuccessfulRequests * HISTORICAL_PAGE_ONE_CEILING.maxAttemptsPerRequest,
    completionCeiling: HISTORICAL_COMPLETION_CEILING,
    cachedResponses: pagination.availableResponses,
    execution,
    pageComparison,
    protectedExperimentResponsesReused: 0,
    output: {
      reportJson: path.join(input.reportDirectory, `${HISTORICAL_REPORT_STEM}.json`),
      reportMarkdown: path.join(input.reportDirectory, `${HISTORICAL_REPORT_STEM}.md`),
      rawResponses: input.experimentDirectory,
    },
    evidence: input.evidence,
    pointInTime: pointInTimeChecks(input.evidence, pageComparison),
    provenance: {
      persistedLabel: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
      chronologicallyValidatedLabel: "CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION",
      contemporaneousLabel: "VERIFIED_CONTEMPORANEOUS_OBSERVATION",
      publicationTimestampsFabricated: false,
      reconstructedEqualsContemporaneous: false,
      eligibleForTraining: false,
      eligibleForProductionPersistence: false,
    },
    researchDataset: {
      proposedDirectory: "services/ml/artifacts/player_data/research/premier-league-2022-2023",
      created: false,
      automaticTrainingEligibility: false,
      prospectivePredictionsModified: false,
    },
    acquisition: compareAcquisitionStrategies({
      leagues: 5,
      completedSeasons: 10,
      matchesPerLeagueSeason: input.fixtures.length > 0 ? input.fixtures.length : 380,
      observedPagesPerSnapshot: 3,
      observedResponseBytes: input.observedResponseBytes,
      observedResponseFiles: input.observedResponseFiles,
      validationCutoffs: 2,
      matchweeks: 38,
      illustrativePlayersPerSeason: input.illustrativePlayersPerSeason,
      pageOneRequests: maximumSuccessfulRequests,
    }),
    recommendation: "C_HYBRID",
    commands: {
      dryRun: HISTORICAL_DRY_RUN_COMMAND,
      authorizedPageOne: HISTORICAL_EXECUTE_COMMAND,
    },
    futureLeakage: {
      endOfSeasonTotalUsableAsPrematchFeature: false,
      fixtureKickoffIsPlayerParticipation: false,
      currentClubIsHistoricalMembership: false,
      matchesAtOrAfterCutoffA: windowA?.fixturesAtOrAfter ?? 0,
      matchesAtOrAfterCutoffB: windowB?.fixturesAtOrAfter ?? 0,
    },
  };
}

export function renderHistoricalSeasonPlan(plan: HistoricalSeasonPlan): string {
  const seasonId = plan.season.status === "FOUND" ? plan.season.season.providerSeasonId : plan.season.status;
  const lines = [
    "# Premier League 2022/2023 max_time plan",
    "",
    `Executed: ${String(plan.executed)}. Provider requests: ${plan.providerRequests}. HTTP requests, including retries: ${plan.httpRequests}.`,
    "",
    `Competition: ${plan.competition.name} (${plan.competition.country}), season ${plan.competition.seasonName}.`,
    `Provider season id: ${seasonId}. Manifest agreement: ${plan.seasonIdAgreement}.`,
    `Cutoffs: ${plan.cutoffs.status}. ${plan.cutoffs.reason ?? "Both instants are inside the stored kickoff window."}`,
    ...plan.cutoffs.windows.map(
      (window) =>
        `- ${window.label}: ${window.cutoff} (${window.maxTimeParameter}). Fixtures before: ${window.fixturesBefore}. Fixtures at or after: ${window.fixturesAtOrAfter}.`,
    ),
    "",
    `Cached responses for this season: ${plan.cachedResponses.length}. Responses reused from the 2026/2027 directory: ${plan.protectedExperimentResponsesReused}.`,
    `Execution account: planned before this process ${plan.execution.plannedBeforeExecution.length}, executed ${plan.execution.requestsExecuted}, saved ${plan.execution.responsesSavedThisRun}, validated ${plan.execution.responsesValidated}, reused from cache ${plan.execution.responsesReusedFromCache}, rejected ${plan.execution.responsesRejectedByValidation}, page 1 still required ${plan.execution.requestsRequiredForPageOneCompletion}, discovered pages still required ${plan.execution.requestsRequiredForDiscoveredPages}. Invalid responses counted as cache: ${plan.execution.invalidResponsesCountedAsCached}.`,
    `Planned page-1 calls: ${plan.plannedPageOneRequests.map((page) => `${page.label} page ${page.page}`).join(", ") || "none"}.`,
    ...comparisonLines(plan.pageComparison),
    `Maximum successful requests: ${plan.maximumSuccessfulRequests}. Maximum HTTP attempts, including retries: ${plan.maximumHttpAttemptsIncludingRetries}.`,
    `Pagination: ${plan.paginationUncertainty}`,
    `Completion ceiling, not authorized: ${plan.completionCeiling.successfulRequests} successful requests and ${plan.completionCeiling.httpAttemptsIncludingRetries} HTTP attempts.`,
    "",
    `Independent player-match evidence: ${plan.evidence.limitation ?? "Player-match rows are stored."}`,
    `Raw match payloads: ${plan.evidence.rawMatchPayloads}. Payloads with a player field: ${plan.evidence.rawMatchPayloadsWithPlayerFields}. Dated memberships: ${plan.evidence.datedMemberships}.`,
    "",
    ...plan.pointInTime.map((check) => `- ${check.id}: ${check.status}. ${check.detail}`),
    "",
    ...plan.acquisition.map(
      (item) =>
        `- ${item.id}: successful ${item.successfulRequests ?? "unpriced"}, HTTP ceiling ${item.httpAttemptsIncludingRetries ?? "unpriced"}. ${item.coverage}`,
    ),
    "",
    `Recommended architecture: ${plan.recommendation}.`,
    "A reconstructed snapshot is not a contemporaneous observation. No publication time is fabricated. Prospective predictions are not modified.",
    "",
    `- Dry run: \`${plan.commands.dryRun}\``,
    `- Future authorized page 1: \`${plan.commands.authorizedPageOne}\``,
    "",
    closingLine(plan),
    "",
  ];
  return lines.join("\n");
}

function closingLine(plan: HistoricalSeasonPlan): string {
  if (plan.executionBlocked) {
    return `Blocked: ${plan.blockedReason}`;
  }
  const pageOneStored = (["A", "B"] as const).every((label) => plan.cachedResponses.some((page) => page.label === label && page.page === 1));
  if (pageOneStored && plan.plannedPageOneRequests.length === 0) {
    return "Page 1 is already stored and was not requested again. Later pages reported by the pager stay unauthorized. The stored rows remain reconstructed and are not training data.";
  }
  return "The dry run is ready. Execution still requires the authorized command.";
}

export function directoriesAreSeparate(experimentDirectory: string, protectedDirectory: string): boolean {
  const experiment = path.resolve(experimentDirectory);
  const protectedRoot = path.resolve(protectedDirectory);
  return experiment !== protectedRoot && !experiment.startsWith(`${protectedRoot}${path.sep}`) && !protectedRoot.startsWith(`${experiment}${path.sep}`);
}

export function historicalScopeFromCutoffs(cutoffA: string, cutoffB: string): ExperimentScope {
  return {
    ...PREMIER_LEAGUE_2022_SCOPE,
    cutoffA,
    cutoffB,
  };
}

export function defaultHistoricalDirectories(repoRoot: string): {
  reportDirectory: string;
  experimentDirectory: string;
  protectedExperimentDirectory: string;
} {
  return {
    reportDirectory: path.join(repoRoot, "services/ml/artifacts/player_data/reports"),
    experimentDirectory: path.join(repoRoot, "services/ml/artifacts/player_data/experiments", HISTORICAL_EXPERIMENT_KEY),
    protectedExperimentDirectory: path.join(repoRoot, "services/ml/artifacts/player_data/experiments", "max-time"),
  };
}

function comparisonLines(comparison: HistoricalPageComparison | null): string[] {
  if (!comparison) {
    return ["No validated historical page was loaded, so player totals were not compared."];
  }
  const counts = comparison.snapshots.map((snapshot) => `${snapshot.label} ${snapshot.playerCount} players, coverage ${snapshot.coverage}, max_page ${snapshot.maxPage ?? "missing"}, total ${snapshot.totalResults ?? "missing"}`).join(". ");
  const summary = comparison.statisticalSummary;
  return [
    `Stored page comparison: ${counts}.`,
    `Matching provider player ids: ${comparison.matchingProviderPlayerIds.length}. Changed statistics: ${summary.playersWithChangedStatistics}. Unchanged: ${summary.playersWithUnchangedStatistics}. Excluded for missing values: ${summary.playersExcludedForMissingValues}. Field changes: ${summary.totalFieldChanges}.`,
    `Later-match exclusion: ${comparison.laterMatchExclusion}. Published before cutoff: ${comparison.publishedBeforeCutoff}. Historical reconstruction confidence: ${comparison.historicalReconstructionConfidence}.`,
    "Page 1 is not the season population. No publication time is present. The comparison does not make these rows contemporaneous or eligible for training.",
  ];
}

function buildHistoricalPageComparison(input: {
  inventory: ExperimentInventory;
  seasonId: string | null;
  fixtures: SeasonFixture[];
}): HistoricalPageComparison | null {
  if (!input.seasonId) {
    return null;
  }
  const grouped = new Map<"A" | "B", Array<{ requestedPage: number; page: ProviderPlayerPage; fetchedAt: string; requestedCutoff: string; maxTimeParameter: string }>>();
  for (const stored of input.inventory.pages.filter((page) => page.seasonId === input.seasonId)) {
    const payload = providerPage(stored.payload);
    if (!payload) {
      continue;
    }
    const group = grouped.get(stored.label) ?? [];
    group.push({
      requestedPage: stored.page,
      page: payload,
      fetchedAt: stored.fetchedAt,
      requestedCutoff: stored.requestedCutoff,
      maxTimeParameter: stored.maxTimeParameter,
    });
    grouped.set(stored.label, group);
  }
  const snapshots = (["A", "B"] as const).flatMap((label) => {
    const group = grouped.get(label);
    const first = group?.[0];
    if (!group || !first || group.some((page) => page.requestedCutoff !== first.requestedCutoff || page.maxTimeParameter !== first.maxTimeParameter)) {
      return [];
    }
    const fetchedAt = group.map((page) => page.fetchedAt).sort();
    return [
      snapshotFromLeaguePlayersPages({
        label,
        requestedCutoff: first.requestedCutoff,
        maxTimeParameter: first.maxTimeParameter,
        fetchedAt: fetchedAt.at(-1) ?? first.fetchedAt,
        firstObservedAt: fetchedAt[0] ?? first.fetchedAt,
        pages: group.map((page) => ({ requestedPage: page.requestedPage, page: page.page })),
      }),
    ];
  });
  if (snapshots.length === 0) {
    return null;
  }
  const comparison = compareMaxTimeSnapshots({
    snapshots,
    fixtures: input.fixtures,
    firstAppearances: [],
    knownTransfers: [],
    matchParticipation: [],
    datedMemberships: [],
    executed: true,
  });
  return {
    snapshots: snapshots.flatMap((snapshot) =>
      snapshot.label === "A" || snapshot.label === "B"
        ? [{
      label: snapshot.label,
      playerCount: snapshot.players.length,
      coverage: snapshot.coverage,
      maxPage: snapshot.pagination?.maxPage ?? null,
      totalResults: snapshot.pagination?.totalResults ?? null,
      returnedCount: snapshot.pagination?.returnedCount ?? null,
      pagesLoaded: snapshot.pagesLoaded,
      requestedCutoff: snapshot.requestedCutoff,
      maxTimeParameter: snapshot.maxTimeParameter,
      publishedAt: null,
      provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" as const,
      semantics: "UNVERIFIED" as const,
    }]
        : [],
    ),
    matchingProviderPlayerIds: comparison.matchingPlayerIds,
    statisticalSummary: comparison.statisticalSummary,
    statisticalChanges: comparison.statisticalChanges,
    checks: comparison.checks,
    missingFields: comparison.missingFields,
    paginationLimitations: comparison.paginationLimitations,
    laterMatchExclusion: comparison.laterMatchExclusion,
    publishedBeforeCutoff: comparison.publishedBeforeCutoff,
    historicalReconstructionConfidence: comparison.historicalReconstructionConfidence,
    completeSeasonCoverage: comparison.completeSeasonCoverage,
    contemporaneousObservation: false,
    eligibleForTraining: false,
    publicationTimestampPresent: false,
    pageOneIsSeasonPopulation: false,
  };
}

function providerPage(payload: unknown): ProviderPlayerPage | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  if (!Array.isArray((payload as ProviderPlayerPage).data)) {
    return null;
  }
  return payload as ProviderPlayerPage;
}

function pointInTimeChecks(evidence: MatchLevelEvidence, comparison: HistoricalPageComparison | null): HistoricalSeasonPlan["pointInTime"] {
  const missing = evidence.limitation !== null;
  if (comparison) {
    const status = (id: string): ValidationStatus | "NOT_RUN" => comparison.checks.find((item) => item.id === id)?.status ?? "NOT_RUN";
    const detail = (id: string, fallback: string): string => comparison.checks.find((item) => item.id === id)?.detail ?? fallback;
    return [
      { id: "player_identity_stability", status: status("player_identities"), detail: detail("player_identities", "Provider player ids were not compared.") },
      { id: "chronological_consistency", status: status("matches_after_requested_cutoff"), detail: detail("matches_after_requested_cutoff", "last_match_timestamp was not compared with the cutoff.") },
      { id: "cumulative_statistics", status: status("unexpected_cumulative_decreases"), detail: detail("unexpected_cumulative_decreases", "Cumulative decreases were not compared.") },
      { id: "last_match_timestamps", status: status("invalid_timestamps"), detail: detail("invalid_timestamps", "last_match_timestamp was not parsed.") },
      {
        id: "historical_team_membership",
        status: "UNVERIFIED",
        detail: evidence.datedMemberships > 0 ? "Dated memberships exist and were not used to relabel this page-1 comparison." : "No dated membership covers the cutoff. A current club id is not historical evidence.",
      },
      {
        id: "future_match_exclusion",
        status: missing ? "UNVERIFIED" : status("future_match_inclusion"),
        detail: "Individual player match participation is unavailable. A last_match_timestamp at or before the cutoff is not a publication time.",
      },
      { id: "missing_values", status: status("missing_fields"), detail: detail("missing_fields", "Null stays null.") },
      {
        id: "player_population_changes",
        status: comparison.completeSeasonCoverage ? "PASS" : "PARTIAL",
        detail: `Matching provider player ids on the loaded pages: ${comparison.matchingProviderPlayerIds.length}. Page 1 is not the season population.`,
      },
      { id: "pagination", status: status("pagination_inconsistencies"), detail: detail("pagination_inconsistencies", "The pager was not checked.") },
      { id: "provider_corrections", status: "NOT_RUN", detail: "The stored response was not requested again, so a provider correction cannot be observed." },
      {
        id: "reconstructed_snapshot_is_not_contemporaneous",
        status: "PASS",
        detail: "A validated max_time file stays a reconstructed snapshot. Publication time is not fabricated, and the row is not eligible for training.",
      },
    ];
  }
  return [
    { id: "player_identity_stability", status: "NOT_RUN", detail: "No historical snapshot has been requested, so provider player ids were not compared." },
    { id: "chronological_consistency", status: "NOT_RUN", detail: "Chronology can be tested only after both cutoffs are stored." },
    { id: "cumulative_statistics", status: "NOT_RUN", detail: "Cumulative decreases stay untested until two snapshots exist. A missing value stays null." },
    { id: "last_match_timestamps", status: "NOT_RUN", detail: "last_match_timestamp is not available before the response." },
    {
      id: "historical_team_membership",
      status: "UNVERIFIED",
      detail: evidence.datedMemberships > 0 ? "Dated memberships exist and still require a snapshot before they can be compared." : "No dated membership covers the cutoff. A current club id is not historical evidence.",
    },
    {
      id: "future_match_exclusion",
      status: missing ? "UNVERIFIED" : "NOT_RUN",
      detail: "Individual player match participation is unavailable. Fixture kickoffs can bound a later check and do not show whether a season total includes a later match.",
    },
    { id: "missing_values", status: "NOT_RUN", detail: "Null stays null. No historical statistic has been stored." },
    { id: "player_population_changes", status: "NOT_RUN", detail: "Population changes require two complete snapshots." },
    { id: "pagination", status: "UNVERIFIED", detail: "The pager is unknown until page 1 is stored. No page was invented." },
    { id: "provider_corrections", status: "NOT_RUN", detail: "A second fetch of the same page is not authorized, so a correction cannot be observed yet." },
    {
      id: "reconstructed_snapshot_is_not_contemporaneous",
      status: "PASS",
      detail: "A reconstructed snapshot does not become a verified contemporaneous observation. Publication time is not fabricated.",
    },
  ];
}
