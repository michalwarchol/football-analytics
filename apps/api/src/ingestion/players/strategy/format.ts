import type { StrategyReport } from "./build.js";
import type { CoveragePopulation } from "./coverage.js";

export function formatValidation(report: StrategyReport): string {
  const pilot = report.validationPilot;
  const lines = [
    "# Independent historical validation pilot",
    "",
    "Premier League 2022/2023. Reference statistics were not invented. Event chronology and publication time stay separate.",
    "",
  ];
  if ("status" in pilot) {
    lines.push(pilot.note, "");
    return lines.join("\n");
  }
  lines.push(`Sample size: ${pilot.sampleSize}. Seed: ${pilot.seed}. Stratification cutoff: ${pilot.stratificationCutoff}.`);
  lines.push(`Verified transfers identified: ${pilot.verifiedTransfersIdentified}. Players only in the later snapshot: ${pilot.playersOnlyInLaterSnapshot}. Unclassified players, not used to fill quotas: ${pilot.unclassifiedPlayers}.`);
  lines.push("", pilot.samplingNote, "");
  lines.push("| Stratum | Population | Quota | Sampled |");
  lines.push("| --- | ---: | ---: | ---: |");
  for (const [stratum, population] of Object.entries(pilot.stratumPopulations)) {
    const sampled = pilot.rows.filter((row) => row.stratum === stratum).length;
    lines.push(`| ${stratum} | ${population} | ${pilot.quotas[stratum as keyof typeof pilot.quotas]} | ${sampled} |`);
  }
  lines.push("", "| Player id | Name | Stratum | Club id | Appearances | Minutes | Goals | Assists | Yellow | Red | Last match | Status |");
  lines.push("| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |");
  for (const row of pilot.rows) {
    lines.push(`| ${row.providerPlayerId} | ${row.playerName} | ${row.stratum} | ${row.clubIdentifier ?? ""} | ${cell(row.appearances)} | ${cell(row.minutes)} | ${cell(row.goals)} | ${cell(row.assists)} | ${cell(row.yellowCards)} | ${cell(row.redCards)} | ${row.lastMatchAt ?? ""} | ${row.validationStatus} |`);
  }
  lines.push("", "## Definition differences", "");
  for (const note of pilot.definitionDifferences) {
    lines.push(`- ${note}`);
  }
  lines.push("", "## Independent sources", "");
  for (const source of pilot.independentSources) {
    lines.push(`- ${source.source}. ${source.note}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function formatAcquisition(report: StrategyReport): string {
  const lines = [
    "# Historical acquisition comparison",
    "",
    "Target: Premier League, La Liga, Serie A, Bundesliga, and Ligue 1, 2016/2017 through 2025/2026.",
    "Request counts for uncached snapshots use 4 pages. That is the largest observed Premier League snapshot, not an observed pager value for the other leagues.",
    `Recommended strategy: ${report.recommendedHistoricalStrategy.id}. ${report.recommendedHistoricalStrategy.rule}`,
    "",
    "| Strategy | Snapshots | New requests | HTTP attempts | Storage bytes | Covered % | Mean age days | Median age | Max age | >7 days % | >14 days % | >30 days % | Early covered % | Cached pages |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const strategy of report.historicalStrategies) {
    const finished = strategy.simulated.finished;
    lines.push(
      `| ${strategy.id} | ${strategy.estimate.snapshots} | ${strategy.estimate.newSuccessfulRequests} | ${strategy.estimate.maximumHttpAttemptsIncludingOneRetry} | ${strategy.estimate.storageBytesForNewPages} | ${cell(finished.coveredPercentage)} | ${cell(finished.averageAgeDays)} | ${cell(finished.medianAgeDays)} | ${cell(finished.maximumAgeDays)} | ${cell(finished.olderThan7DaysPercentage)} | ${cell(finished.olderThan14DaysPercentage)} | ${cell(finished.olderThan30DaysPercentage)} | ${cell(finished.earlySeasonCoveredPercentage)} | ${strategy.estimate.cachedPagesReused} |`,
    );
  }
  lines.push("", "## League calendars used", "");
  lines.push("| League | Seasons | Finished matches | Matchday clusters | Min clusters in a season | Max clusters in a season | Distinct kickoff dates |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const league of report.leagueCalendar) {
    lines.push(`| ${league.competitionName} | ${league.seasons} | ${league.finishedMatches} | ${league.matchdayClusters} | ${cell(league.minimumMatchdaysInASeason)} | ${cell(league.maximumMatchdaysInASeason)} | ${league.distinctKickoffDates} |`);
  }
  lines.push("", "These figures are not an authorization to call FootyStats.", "");
  return lines.join("\n");
}

export function formatCoverage(report: StrategyReport): string {
  const lines = [
    "# Simulated match coverage",
    "",
    report.predictionCutoffRule,
    "A snapshot is selected only when its requested cutoff is strictly before the prediction cutoff and it belongs to the same league-season. No player statistic is filled in for a hypothetical snapshot.",
    "",
    `Actual stored snapshots. Finished matches: ${report.actualStoredCoverage.finished.matches}. Covered: ${report.actualStoredCoverage.finished.covered}. Uncovered: ${report.actualStoredCoverage.finished.uncovered}.`,
    `Independently verified coverage: ${report.independentlyVerifiedCoverage.status}. ${report.independentlyVerifiedCoverage.note}`,
    "",
  ];
  for (const strategy of report.historicalStrategies) {
    lines.push(`## ${strategy.id}`, "", strategy.description, "", populationLines(strategy.simulated.finished), "");
    lines.push(`Postponed instant fixtures: ${strategy.simulated.postponed.matches}. Covered: ${strategy.simulated.postponed.covered}. Uncovered: ${strategy.simulated.postponed.uncovered}.`);
    lines.push(`Excluded non-instant kickoffs: ${strategy.simulated.excludedNonInstant}. Excluded cancelled or abandoned: ${strategy.simulated.excludedWithdrawn}.`, "");
  }
  return lines.join("\n");
}

export function formatPilot(report: StrategyReport): string {
  const lines = [
    "# Minimum viable historical dataset",
    "",
    `Recommended scope: ${report.recommendedPilot.id}. ${report.recommendedPilot.reason}`,
    `The snapshot frequency used for these sizes is ${report.recommendedHistoricalStrategy.id}.`,
    "",
    "| Scope | Finished matches | Covered | Snapshots | New requests | HTTP attempts | Cached pages | Storage bytes | Train matches | Development validation | Exposed holdout | Untouched test |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const scope of report.pilotScopes) {
    lines.push(
      `| ${scope.id} | ${scope.finishedMatches} | ${scope.potentialCoveredFixtures} | ${scope.requiredSnapshots} | ${scope.newSuccessfulRequests} | ${scope.maximumHttpAttemptsIncludingOneRetry} | ${scope.cachedPagesReused} | ${scope.storageBytesForNewPages} | ${scope.trainingMatches} | ${scope.exposedDevelopmentValidationMatches} | ${scope.exposedHoldoutMatches} | none |`,
    );
  }
  lines.push("");
  for (const scope of report.pilotScopes) {
    lines.push(`## ${scope.id}. ${scope.name}`, "");
    for (const limitation of scope.limitations) {
      lines.push(`- ${limitation}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function formatProspective(report: StrategyReport): string {
  const lines = [
    "# Prospective player collection",
    "",
    `Planning instant: ${report.planningAsOf}. Current season: 2026/2027. This command does not send a request.`,
    "",
    "| Strategy | Refreshes | Remaining fixtures | Covered | Uncovered | Max age days | Blank weeks | Refreshes in blank weeks | Minimum requests | Ceiling requests | HTTP ceiling | Per week | Per month |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const plan of report.prospective) {
    lines.push(
      `| ${plan.strategyId} | ${plan.refreshes} | ${plan.remainingFixtures} | ${plan.coveredRemainingFixtures} | ${plan.uncoveredRemainingFixtures} | ${cell(plan.maximumAgeDays)} | ${plan.blankIsoWeeksInHorizon} | ${plan.refreshesDuringBlankWeeks} | ${plan.minimumSuccessfulRequests} | ${plan.ceilingSuccessfulRequests} | ${plan.maximumHttpAttemptsAtOneRetry} | ${cell(plan.ceilingRequestsPerWeek)} | ${cell(plan.ceilingRequestsPerMonth)} |`,
    );
  }
  lines.push(
    "",
    "The minimum request count is the full page ceiling. A matching checksum for page 1 does not establish that later pages are unchanged, so those pages stay in the estimate.",
    "",
    `Recommended: ${report.recommendedProspectiveStrategy.id}. ${report.recommendedProspectiveStrategy.rule}`,
    "",
  );
  lines.push("Page ceilings:", "");
  for (const ceiling of report.prospectivePageCeilings) {
    lines.push(`- ${ceiling.competitionKey}: ${ceiling.pages} pages (${ceiling.pagesSource}).`);
  }
  lines.push("", "## Future execution", "");
  for (const step of report.prospectiveExecutionPlan) {
    lines.push(`- ${step}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function formatProvenance(report: StrategyReport): string {
  const lines = [
    "# Prospective provenance policy",
    "",
    `Production function: ${report.provenancePolicy.productionFunction}. Modified by this phase: ${report.provenancePolicy.productionFunctionModified}.`,
    "The production rule still requires a provider publishedAt before a current observation can be used. That requirement is intact. It makes every current player row ineligible while the provider schema has no publication time, including a row whose bytes were stored before the cutoff.",
    "The research policy below is a separate label. It uses the local receipt time of every required page. It does not fabricate publishedAt and it does not reclassify a reconstructed historical snapshot.",
    "",
  ];
  for (const rule of report.provenancePolicy.rules) {
    lines.push(`- ${rule}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function formatCatalog(report: StrategyReport): string {
  const catalog = report.featureCatalog;
  const lines = [
    "# Expanded player feature catalog",
    "",
    `Activated: ${catalog.activated}. Computed: ${catalog.computed}. Injuries: ${catalog.injuriesIncluded}. Availability: ${catalog.availabilityIncluded}. Expected lineups: ${catalog.expectedLineupsIncluded}. Match-level player statistics: ${catalog.matchLevelStatisticsIncluded}.`,
    "",
  ];
  const squad = catalog.features.filter((feature) => feature.side === "SQUAD");
  for (const feature of squad) {
    lines.push(`## ${feature.id}`, "");
    lines.push(`Priority: ${feature.priority}. Source: ${feature.sourceStatus}. Production: ${feature.productionEligibility}.`);
    lines.push(`Formula: ${feature.formula}`);
    lines.push(`Home, away, and difference ids: home_${feature.id}, away_${feature.id}, ${feature.id}_difference.`);
    lines.push(`Required fields: ${feature.requiredSourceFields.join(", ")}.`);
    lines.push(`Missing values: ${feature.missingValueHandling}`);
    lines.push(`Zero denominator: ${feature.zeroDenominatorHandling}`);
    lines.push(`Membership: ${feature.historicalMembershipRequirement}`);
    lines.push(`Freshness: ${feature.snapshotFreshnessRequirement}`);
    lines.push(`Retrospective: ${feature.retrospectiveResearchEligibility}. Prospective: ${feature.prospectiveResearchEligibility}.`);
    lines.push(`Redundancy: ${feature.redundancyWithTeamFeatures}`);
    lines.push("Leakage:");
    for (const risk of feature.dataLeakage) {
      lines.push(`- ${risk}`);
    }
    lines.push("");
  }
  lines.push("## Not introduced", "");
  for (const item of catalog.notIntroduced) {
    lines.push(`- ${item}`);
  }
  lines.push("");
  return lines.join("\n");
}

function populationLines(population: CoveragePopulation): string {
  return [
    `Finished matches: ${population.matches}. Covered: ${population.covered} (${cell(population.coveredPercentage)}%). Uncovered: ${population.uncovered}.`,
    `Age in days among covered matches. Mean: ${cell(population.averageAgeDays)}. Median: ${cell(population.medianAgeDays)}. Maximum: ${cell(population.maximumAgeDays)}.`,
    `Older than 7, 14, and 30 days: ${population.olderThan7Days} (${cell(population.olderThan7DaysPercentage)}%), ${population.olderThan14Days} (${cell(population.olderThan14DaysPercentage)}%), ${population.olderThan30Days} (${cell(population.olderThan30DaysPercentage)}%).`,
    `Early-season fixtures, first ${14} days: ${population.earlySeasonCovered} of ${population.earlySeasonMatches} covered (${cell(population.earlySeasonCoveredPercentage)}%).`,
  ].join("\n");
}

function cell(value: number | null): string {
  return value === null ? "" : String(value);
}
