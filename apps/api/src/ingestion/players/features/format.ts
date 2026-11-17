import type { CoverageReport, FeatureMatrixResult, QualityReport } from "./matrix.js";
import type { AcquisitionReadiness } from "./readiness.js";
import type { ValidationGate } from "./validation-gate.js";

export function formatCoverage(coverage: CoverageReport): string {
  const lines = [
    "# Player feature coverage",
    "",
    coverage.note,
    "",
    "Chronological snapshot coverage and usable feature coverage are separate counts. A preceding snapshot can still leave every feature null.",
    "",
    "| Freshness | Matches | Preceding snapshot | Fresh snapshot | Both teams mapped | Home features | Away features | Difference features | Strict verified | Exploratory only |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const threshold of coverage.thresholds) {
    lines.push(
      `| ${threshold.label} | ${threshold.matches} | ${threshold.precedingHistoricalSnapshot} | ${threshold.sufficientlyFreshSnapshot} | ${threshold.bothTeamsMapped} | ${threshold.allHomeFeaturesNonNull} | ${threshold.allAwayFeaturesNonNull} | ${threshold.allDifferenceFeaturesNonNull} | ${threshold.strictVerified} | ${threshold.exploratoryFeaturesOnly} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function formatQuality(quality: QualityReport, matrix: FeatureMatrixResult, gate: ValidationGate, readiness: AcquisitionReadiness): string {
  const lines = [
    "# Player feature quality",
    "",
    "This is an exploratory diagnostic on the unlimited-age reconstructed matrix. It is not a predictive-performance result and it does not select features on the published holdout.",
    "",
    `Normalized depth is summarized and is not in the feature matrix. Non-null diagnostic rows: ${quality ? matrix.normalizedDepth.distribution.nonNull : 0}.`,
    "",
    "## Distributions",
    "",
    "| Feature | Non-null | Null | Zero | Mean | Median | Std | Min | Max | Constant |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const [name, distribution] of Object.entries(quality.features)) {
    lines.push(
      `| ${name} | ${distribution.nonNull} | ${distribution.nullCount} | ${distribution.zeroCount} | ${cell(distribution.mean)} | ${cell(distribution.median)} | ${cell(distribution.standardDeviation)} | ${cell(distribution.minimum)} | ${cell(distribution.maximum)} | ${distribution.constant ? "yes" : "no"} |`,
    );
  }
  lines.push("", "## Season coverage", "");
  const coveredSeasons = quality.coverageBySeason.filter((season) => season.precedingSnapshot > 0);
  const uncoveredSeasons = quality.coverageBySeason.length - coveredSeasons.length;
  for (const season of coveredSeasons) {
    lines.push(`- ${season.competitionKey} ${season.seasonName}: ${season.matches} matches, ${season.precedingSnapshot} with a preceding snapshot, ${season.allEighteenFeaturesNonNull} with all 18 exploratory features.`);
  }
  lines.push(`- Other competition-seasons with no preceding snapshot: ${uncoveredSeasons}.`);
  lines.push("", "## Snapshot age", "");
  for (const bucket of quality.coverageBySnapshotAge) {
    lines.push(`- ${bucket.bucket} days: ${bucket.matches} matches, ${bucket.allEighteenFeaturesNonNull} with all 18 features.`);
  }
  lines.push("", "## Membership exclusions", "");
  for (const [reason, count] of Object.entries(quality.membershipExclusions)) {
    lines.push(`- ${reason}: ${count}`);
  }
  lines.push("", "## Possibly redundant player features", "");
  if (quality.potentiallyRedundantPlayerFeatures.length === 0) {
    lines.push("No pair reached an absolute Pearson correlation of 0.9 on at least 30 comparable rows outside the published holdout seasons.");
  } else {
    for (const pair of quality.potentiallyRedundantPlayerFeatures) {
      lines.push(`- ${pair.left} and ${pair.right}: Pearson ${cell(pair.pearson)} on ${pair.rows} rows.`);
    }
  }
  lines.push("", "## Last match timestamps", "");
  lines.push(`Missing lastMatchAt with zero appearances: ${matrix.lastMatchAt.missingLastMatchAtWithZeroAppearances}.`);
  lines.push(`Missing lastMatchAt with positive appearances: ${matrix.lastMatchAt.missingLastMatchAtWithPositiveAppearances}.`);
  lines.push("Neither case is given a fabricated timestamp.");
  lines.push("", "## Independent validation", "");
  lines.push(gate.pilot.limitation);
  lines.push("");
  for (const requirement of gate.minimumEvidenceBeforeRetrospectiveTraining) {
    lines.push(`- ${requirement}`);
  }
  lines.push("", "### Manual review", "");
  lines.push(`- Appearances. ${gate.manualWorkflow.appearances}`);
  lines.push(`- Minutes. ${gate.manualWorkflow.minutes}`);
  lines.push(`- Goals. ${gate.manualWorkflow.goals}`);
  lines.push(`- Assists. ${gate.manualWorkflow.assists}`);
  lines.push("", "## Acquisition readiness", "");
  for (const reason of readiness.reasons) {
    lines.push(`- ${reason}`);
  }
  lines.push("");
  lines.push(readiness.stagedAlternative.description);
  lines.push("A pre-season or pre-first-fixture max_time response is not assumed to contain a valid player population.");
  lines.push("");
  return lines.join("\n");
}

function cell(value: number | null): string {
  if (value === null) {
    return "";
  }
  return String(Math.round(value * 10000) / 10000);
}
