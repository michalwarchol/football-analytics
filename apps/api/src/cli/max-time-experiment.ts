import { createPrismaClient } from "@football-analytics/database";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { loadRepoEnv, readManifest, repoPath } from "./historical-commands.js";
import { parseMaxTimeArguments, type MaxTimeArguments } from "../ingestion/players/max-time-experiment/arguments.js";
import {
  createBudgetedExperimentFetch,
  createBudgetedLeaguePlayersFetch,
  ExperimentBudgetError,
  type CompletionBudget,
} from "../ingestion/players/max-time-experiment/budget.js";
import { classifyMatchLevelEvidence, loadMatchLevelEvidence } from "../ingestion/players/max-time-experiment/historical-evidence.js";
import {
  defaultHistoricalDirectories,
  historicalScopeFromCutoffs,
  providerSeasonIdFromManifest,
} from "../ingestion/players/max-time-experiment/historical-plan.js";
import { historicalExecutionExitCode, runHistoricalSeasonExperiment } from "../ingestion/players/max-time-experiment/historical-run.js";
import { createPrismaMaxTimeReader, readPremierLeagueSeasonByName, readSeasonFixtures, unavailableReader } from "../ingestion/players/max-time-experiment/read-current.js";
import { runMaxTimeExperiment } from "../ingestion/players/max-time-experiment/run.js";
import type { SeasonResolution } from "../ingestion/players/max-time-experiment/types.js";

const code = await main(process.argv.slice(2));
process.exitCode = code;

async function main(argv: string[]): Promise<number> {
  let parsed: MaxTimeArguments;
  try {
    parsed = parseMaxTimeArguments(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid arguments. No provider request was sent.");
    return 2;
  }
  loadRepoEnv();
  if (parsed.seasonName === "2022/2023") {
    return runHistoricalCommand(parsed);
  }
  const reportDirectory = repoPath("services/ml/artifacts/player_data/reports");
  const experimentDirectory = repoPath("services/ml/artifacts/player_data/experiments/max-time");
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const prisma = databaseUrl ? createPrismaClient(databaseUrl) : null;
  const reader = prisma
    ? createPrismaMaxTimeReader(prisma)
    : unavailableReader("DATABASE_URL is not set. Stored observations were not read, and no provider request was sent.");
  try {
    const result = await runMaxTimeExperiment({
      execute: parsed.execute,
      completePages: parsed.completePages,
      successfulRequestBudget: parsed.budget,
      reader,
      reportDirectory,
      experimentDirectory,
      createTransport: ({ mode, budget }) => {
        const apiKey = requiredApiKey();
        const baseUrl = process.env.FOOTYSTATS_BASE_URL;
        if (mode === "allow-list") {
          return createBudgetedExperimentFetch({ apiKey, baseUrl, budget });
        }
        return createBudgetedLeaguePlayersFetch({ apiKey, baseUrl });
      },
    });
    console.log(
      JSON.stringify(
        {
          dryRun: result.plan.dryRun,
          experimentExecuted: result.plan.experimentExecuted,
          providerRequests: result.providerRequests,
          httpRequests: result.httpRequests,
          season: result.plan.season,
          page: result.plan.page,
          cutoffs: result.plan.cutoffs,
          requests: result.plan.requests,
          budget: result.plan.budget,
          preExecutionMissingPages: result.report.phases.preExecutionPlan.missingPages.map((page) => ({ label: page.label, page: page.page })),
          executionSummary: result.report.phases.executionSummary,
          postExecutionMissingPages: result.report.phases.postExecutionState.missingPages.map((page) => ({ label: page.label, page: page.page })),
          postExecutionStoredPages: result.report.phases.postExecutionState.availableResponses.length,
          availableResponses: result.plan.pagination.availableResponses.map((page) => ({
            label: page.label,
            page: page.page,
            checksum: page.checksum,
          })),
          missingPages: result.plan.pagination.missingPages.map((page) => ({ label: page.label, page: page.page })),
          newSuccessfulRequestsRequired: result.plan.pagination.newSuccessfulRequestsRequired,
          maxHttpAttemptsIncludingRetries: result.plan.pagination.maxHttpAttemptsIncludingRetries,
          applicableBudget: result.plan.pagination.applicableBudget,
          blockedReason: result.plan.pagination.blockedReason,
          estimatedRequestCount: result.plan.estimatedRequestCount,
          output: result.plan.output,
          commands: result.plan.commands,
          checks: result.report.comparison.checks.map((item) => ({ id: item.id, status: item.status, count: item.count })),
          laterMatchExclusion: result.report.comparison.laterMatchExclusion,
          publishedBeforeCutoff: result.report.comparison.publishedBeforeCutoff,
          historicalReconstructionConfidence: result.report.comparison.historicalReconstructionConfidence,
          productionWrites: result.productionWrites,
        },
        null,
        2,
      ),
    );
    if (!parsed.execute) {
      const remaining = result.plan.pagination.newSuccessfulRequestsRequired;
      console.log(
        remaining === 0
          ? "Dry run only. No league-players request was sent. Stored pages are complete and were not requested again."
          : "Dry run only. No league-players request was sent. Existing pages are reused. Missing pages stay unrequested until --execute --complete-pages --budget <successful-requests>.",
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof ExperimentBudgetError) {
      console.error(error.message);
      return 2;
    }
    const message = error instanceof Error ? error.message : "The max_time experiment failed.";
    console.error(message);
    return 1;
  } finally {
    await prisma?.$disconnect();
  }
}

async function runHistoricalCommand(parsed: MaxTimeArguments): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const prisma = databaseUrl ? createPrismaClient(databaseUrl) : null;
  const scope = historicalScopeFromCutoffs(parsed.cutoffA ?? "", parsed.cutoffB ?? "");
  const directories = defaultHistoricalDirectories(repoPath());
  try {
    let database: SeasonResolution = { status: "UNAVAILABLE", reason: "DATABASE_URL is not set. No provider request was sent." };
    let fixtures: Awaited<ReturnType<typeof readSeasonFixtures>> = [];
    let evidence = classifyMatchLevelEvidence({
      playerMatchRows: 0,
      lineupRows: 0,
      minutesRows: 0,
      goalRows: 0,
      assistRows: 0,
      substitutionRows: 0,
      datedMemberships: 0,
      rawMatchPayloads: 0,
      rawMatchPayloadsWithPlayerFields: 0,
      playerSeasonRows: 0,
    });
    let prospectivePredictions = prisma ? await prisma.prospectivePrediction.count() : null;
    if (prisma) {
      database = await readPremierLeagueSeasonByName(prisma, scope.seasonName);
      if (database.status === "FOUND") {
        fixtures = await readSeasonFixtures(prisma, database.season.internalSeasonId);
        evidence = await loadMatchLevelEvidence(prisma, database.season.internalSeasonId);
      }
    }
    let manifestProviderSeasonId: string | null = null;
    try {
      const manifest = await readManifest(repoPath("data/footystats/season-discovery.json"));
      manifestProviderSeasonId = providerSeasonIdFromManifest(manifest, scope);
    } catch {
      manifestProviderSeasonId = null;
    }
    const observed = await storedResponseSize(directories.protectedExperimentDirectory);
    const result = await runHistoricalSeasonExperiment({
      execute: parsed.execute,
      authorizeHistorical: parsed.authorizeHistorical,
      completePages: parsed.completePages,
      successfulRequestBudget: parsed.budget,
      scope,
      database,
      manifestProviderSeasonId,
      fixtures,
      evidence,
      reportDirectory: directories.reportDirectory,
      experimentDirectory: directories.experimentDirectory,
      protectedExperimentDirectory: directories.protectedExperimentDirectory,
      observedResponseBytes: observed.bytes,
      observedResponseFiles: observed.files,
      illustrativePlayersPerSeason: 502,
      createTransport: parsed.execute
        ? (budget: CompletionBudget) =>
            createBudgetedExperimentFetch({
              apiKey: requiredApiKey(),
              baseUrl: process.env.FOOTYSTATS_BASE_URL,
              budget,
            })
        : undefined,
    });
    console.log(
      JSON.stringify(
        {
          dryRun: result.plan.dryRun,
          executed: result.plan.executed,
          executionAuthorized: result.plan.executionAuthorized,
          executionSucceeded: result.plan.executionSucceeded,
          providerRequests: result.providerRequests,
          httpRequests: result.httpRequests,
          season: result.plan.season,
          seasonIdAgreement: result.plan.seasonIdAgreement,
          manifestProviderSeasonId: result.plan.manifestProviderSeasonId,
          cutoffs: result.plan.cutoffs,
          plannedPageOneRequests: result.plan.plannedPageOneRequests,
          maximumSuccessfulRequests: parsed.completePages
            ? result.plan.completion.newSuccessfulRequestsRequired
            : result.plan.maximumSuccessfulRequests,
          maximumHttpAttemptsIncludingRetries: parsed.completePages
            ? result.plan.completion.maxHttpAttemptsIncludingRetries
            : result.plan.maximumHttpAttemptsIncludingRetries,
          paginationUncertainty: result.plan.paginationUncertainty,
          completionCeiling: result.plan.completionCeiling,
          cachedResponses: result.plan.cachedResponses.length,
          missingPages: parsed.completePages ? result.plan.completion.missingPages.length : result.plan.plannedPageOneRequests.length,
          missingPageRequests: result.plan.completion.missingPages,
          newSuccessfulRequestsRequired: parsed.completePages
            ? result.plan.completion.newSuccessfulRequestsRequired
            : result.plan.plannedPageOneRequests.length,
          maxHttpAttemptsIncludingRetries: parsed.completePages
            ? result.plan.completion.maxHttpAttemptsIncludingRetries
            : result.plan.maximumHttpAttemptsIncludingRetries,
          experimentPagination: result.plan.completion.experimentPagination,
          requestAccounting: result.plan.requestAccounting,
          validationLayers: result.plan.validationLayers,
          phases: result.plan.phases,
          execution: result.plan.execution,
          pageComparison: result.plan.pageComparison
            ? {
                snapshots: result.plan.pageComparison.snapshots,
                matchingProviderPlayerIds: result.plan.pageComparison.matchingProviderPlayerIds.length,
                playersOnlyInA: result.plan.pageComparison.playersOnlyInA.length,
                playersOnlyInB: result.plan.pageComparison.playersOnlyInB.length,
                clubAssignmentChanges: result.plan.pageComparison.clubAssignmentChanges,
                featureReadiness: result.plan.pageComparison.featureReadiness,
                statisticalSummary: result.plan.pageComparison.statisticalSummary,
                laterMatchExclusion: result.plan.pageComparison.laterMatchExclusion,
                publishedBeforeCutoff: result.plan.pageComparison.publishedBeforeCutoff,
                historicalReconstructionConfidence: result.plan.pageComparison.historicalReconstructionConfidence,
                completeSeasonCoverage: result.plan.pageComparison.completeSeasonCoverage,
                contemporaneousObservation: result.plan.pageComparison.contemporaneousObservation,
                eligibleForTraining: result.plan.pageComparison.eligibleForTraining,
                publicationTimestampPresent: result.plan.pageComparison.publicationTimestampPresent,
                pageOneIsSeasonPopulation: result.plan.pageComparison.pageOneIsSeasonPopulation,
              }
            : null,
          evidence: result.plan.evidence,
          recommendation: result.plan.recommendation,
          output: result.plan.output,
          commands: result.plan.commands,
          executionBlocked: result.plan.executionBlocked,
          blockedReason: result.plan.blockedReason,
          productionWrites: result.productionWrites,
          prospectivePredictionsRead: prospectivePredictions,
          prospectivePredictionsModified: false,
        },
        null,
        2,
      ),
    );
    if (!parsed.execute) {
      console.log(
        parsed.completePages
          ? `Dry run only. No FootyStats request was sent. Missing pages: ${result.plan.completion.missingPages.length}. New requests required: ${result.plan.completion.newSuccessfulRequestsRequired}. Experiment pagination: ${result.plan.completion.experimentPagination}. Cached page-1 responses were reused. The 2026/2027 experiment files were not modified.`
          : "Dry run only. No FootyStats request was sent. The 2026/2027 experiment files were not modified.",
      );
    }
    return historicalExecutionExitCode({
      execute: parsed.execute,
      executionBlocked: result.plan.executionBlocked,
    });
  } catch (error) {
    if (error instanceof ExperimentBudgetError) {
      console.error(error.message);
      return 2;
    }
    console.error(error instanceof Error ? error.message : "The historical plan failed. No provider request was sent.");
    return 1;
  } finally {
    await prisma?.$disconnect();
  }
}

async function storedResponseSize(directory: string): Promise<{ files: number; bytes: number }> {
  try {
    const names = (await readdir(directory)).filter((name) => name.endsWith(".json"));
    let bytes = 0;
    for (const name of names) {
      bytes += (await stat(path.join(directory, name))).size;
    }
    return { files: names.length, bytes };
  } catch {
    return { files: 0, bytes: 0 };
  }
}

function requiredApiKey(): string {
  const apiKey = process.env.FOOTYSTATS_API_KEY?.trim();
  if (!apiKey) {
    throw new ExperimentBudgetError("FOOTYSTATS_API_KEY is not set. No provider request was sent.");
  }
  return apiKey;
}
