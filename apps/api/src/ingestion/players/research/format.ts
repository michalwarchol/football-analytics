import type { FeatureEligibility } from "./eligibility.js";
import type { TeamAggregateProposal } from "./aggregation.js";
import type { AcquisitionStrategy } from "./cost.js";
import type { FieldCompletenessCutoff, SeasonValidationReport } from "./schema.js";

export function formatFieldReport(reports: FieldCompletenessCutoff[]): string {
  const lines = ["# Field completeness", ""];
  if (reports.length === 0) {
    lines.push("No cutoff was loaded.");
  }
  for (const report of reports) {
    lines.push(`## ${report.competitionName} ${report.seasonName} ${report.requestedCutoff}`, "");
    lines.push(`Population: ${report.populationClaim}. Coverage: ${report.coverage}. Included in the research dataset: ${report.includedInResearchDataset}.`);
    lines.push(`Players: ${report.players}. Valid player ids: ${report.validPlayerIds}. Duplicate player ids: ${report.duplicatePlayerIds.length}. Missing player ids: ${report.missingPlayerIds}.`);
    lines.push(`Unresolved club memberships: ${report.unresolvedClubMemberships}. Missing lastMatchAt: ${report.missingLastMatchAt}. Appearances with missing lastMatchAt: ${report.appearancesWithMissingLastMatchAt}. Raw last-match timestamp zero: ${report.rawLastMatchTimestampZero}.`);
    lines.push(`Players with chronological anomalies: ${report.playersWithChronologicalAnomalies}. Anomaly events: ${report.chronologicalAnomalyEvents}.`);
    lines.push("");
    lines.push("| Field | Non-null | Null | Zero | Non-null % |");
    lines.push("| --- | ---: | ---: | ---: | ---: |");
    for (const [field, stat] of Object.entries(report.fields)) {
      lines.push(`| ${field} | ${stat.nonNull} | ${stat.nullCount} | ${stat.zeroCount ?? ""} | ${stat.nonNullPercentage ?? ""} |`);
    }
    lines.push("");
    lines.push("Zero is a measured value. Null is a missing value. A raw last-match timestamp of 0 is an absent timestamp, counted separately from a numeric zero.");
    lines.push("");
  }
  return lines.join("\n");
}

export function formatValidation(report: SeasonValidationReport): string {
  const lines = [
    `# Historical validation — ${report.seasonName}`,
    "",
    `Status: ${report.status}. Provenance promotion applied: ${report.provenancePromotion.applied}. Stored provenance: ${report.provenancePromotion.storedProvenance}.`,
    "",
    report.provenancePromotion.reason,
    "",
    "| Check | Status | Count | Detail |",
    "| --- | --- | ---: | --- |",
  ];
  for (const item of report.checks) {
    lines.push(`| ${item.id} | ${item.status} | ${item.count} | ${item.detail.replaceAll("|", "/")} |`);
  }
  lines.push("");
  lines.push(`Verified transfers: ${report.verifiedTransfers.length}.`);
  lines.push(`Club identifier changes: ${report.clubIdentifierChanges.length}.`);
  if (report.statisticalComparison) {
    const stats = report.statisticalComparison;
    lines.push(
      `Shared players: ${stats.playersCompared}. Changed: ${stats.playersWithChangedStatistics}. Unchanged: ${stats.playersWithUnchangedStatistics}. Excluded for a missing value: ${stats.playersExcludedForMissingValues}. Field changes: ${stats.totalFieldChanges}.`,
    );
  }
  lines.push("");
  lines.push("A passing checksum does not prove that the provider published the totals at the requested cutoff.");
  lines.push("");
  return lines.join("\n");
}

export function formatEligibility(fields: FeatureEligibility[]): string {
  const lines = [
    "# Feature readiness",
    "",
    "No field is marked eligible for production training or prospective modeling.",
    "",
    "| Field | Research suitability | Publication | Match evidence | Membership | Leakage | Production |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const field of fields) {
    lines.push(
      `| ${field.label} | ${field.researchSuitability} | ${field.historicalPublicationEvidence} | ${field.independentMatchLevelEvidence} | ${field.historicalMembershipEvidence} | ${field.dataLeakageRisk} | ${field.productionSuitability} |`,
    );
  }
  lines.push("");
  for (const field of fields) {
    lines.push(`- ${field.note}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function formatAggregation(features: TeamAggregateProposal[]): string {
  const lines = [
    "# Team aggregation design",
    "",
    "These aggregates are not computed and are not active features.",
    "",
  ];
  for (const feature of features) {
    lines.push(`## ${feature.id}`, "");
    lines.push(feature.formula);
    lines.push("");
    lines.push(`Cutoff: ${feature.historicalCutoffRequirement}`);
    lines.push("");
    lines.push(`Membership: ${feature.membershipEvidenceRequirement}`);
    lines.push("");
    lines.push(`Missing values: ${feature.missingValueHandling}`);
    lines.push("");
    lines.push("Leakage:");
    for (const risk of feature.dataLeakageRisks) {
      lines.push(`- ${risk}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export function formatCost(input: { strategies: AcquisitionStrategy[]; associationRule: string[] }): string {
  const lines = [
    "# Historical ingestion cost comparison",
    "",
    "These figures are products of labeled assumptions. They are not an authorization to call FootyStats, and player-match participation is not assumed to exist.",
    "",
    "| Strategy | Snapshots | Successful requests | HTTP attempts with one retry | Storage bytes |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const strategy of input.strategies) {
    lines.push(`| ${strategy.name} | ${formatNullable(strategy.storedSnapshots)} | ${formatNullable(strategy.successfulRequests)} | ${formatNullable(strategy.httpAttemptsIncludingOneRetry)} | ${formatNullable(strategy.storageBytes)} |`);
  }
  lines.push("");
  for (const strategy of input.strategies) {
    lines.push(`## ${strategy.name}`, "");
    lines.push(`Resolution: ${strategy.temporalResolution}`);
    lines.push("");
    lines.push(`Coverage: ${strategy.coverage}`);
    lines.push("");
    lines.push(`Staleness: ${strategy.featureStaleness}`);
    lines.push("");
    lines.push(`Leakage: ${strategy.leakageRisk}`);
    lines.push("");
    lines.push(`Usefulness: ${strategy.expectedUsefulness}`);
    lines.push("");
    lines.push("Assumptions:");
    for (const assumption of strategy.assumptions) {
      lines.push(`- ${assumption}`);
    }
    lines.push("");
  }
  lines.push("## Associating a snapshot with a prediction cutoff", "");
  for (const rule of input.associationRule) {
    lines.push(`- ${rule}`);
  }
  lines.push("");
  return lines.join("\n");
}

function formatNullable(value: number | null): string {
  return value === null ? "unavailable" : String(value);
}
