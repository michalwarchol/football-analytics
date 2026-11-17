import { PROPOSED_PILOT } from "./constants.js";
import type { CoverageReport } from "./matrix.js";

export interface AcquisitionReadiness {
  proposedPilot: typeof PROPOSED_PILOT & { executed: false };
  justifiesProposedCollection: false;
  reasons: string[];
  observedExploratoryCoverage: {
    unlimitedMatchesWithAllEighteenFeatures: number;
    fresh30DayMatchesWithAllEighteenFeatures: number;
    strictVerifiedMatches: number;
  };
  stagedAlternative: {
    description: string;
    reuseCachedSnapshotWhen: string[];
    doNotAssumePreseasonPopulation: true;
    requestsExecuted: 0;
  };
  pageOneChecksumSkipsLaterPages: false;
}

export function buildAcquisitionReadiness(coverage: CoverageReport): AcquisitionReadiness {
  const unlimited = coverage.thresholds.find((threshold) => threshold.thresholdDays === null);
  const fresh30 = coverage.thresholds.find((threshold) => threshold.thresholdDays === 30);
  const exploratoryMatches = unlimited?.exploratoryFeaturesOnly ?? 0;
  const freshMatches = fresh30?.exploratoryFeaturesOnly ?? 0;
  const strictMatches = unlimited?.strictVerified ?? 0;
  return {
    proposedPilot: { ...PROPOSED_PILOT, executed: false },
    justifiesProposedCollection: false,
    reasons: [
      `The proposed Premier League 2021/2022–2023/2024 pilot is ${PROPOSED_PILOT.fixtures} fixtures, ${PROPOSED_PILOT.snapshots} snapshots, ${PROPOSED_PILOT.successfulRequests} new successful requests, and ${PROPOSED_PILOT.maximumHttpAttempts} maximum HTTP attempts. It is not authorized.`,
      `Strict verified matches in the current matrix: ${strictMatches}. Exploratory matches with all 18 features under an unlimited age: ${exploratoryMatches}. The same count inside 30 days: ${freshMatches}.`,
      "Those exploratory values still have unverified publication times and unverified historical membership. They do not show that the six features would be valid training inputs after 548 additional requests.",
      "2021/2022 and 2023/2024 have no cached player snapshot here, so most of the 1,140 fixtures would be new collection rather than a reuse of the four stored snapshots.",
      "The independent validation pilot still has no verified reference values.",
      "A lower-cost next step is to keep using a cached snapshot when it is strictly before the prediction cutoff and inside an explicit freshness threshold, instead of buying a new snapshot on every predefined matchday.",
    ],
    observedExploratoryCoverage: {
      unlimitedMatchesWithAllEighteenFeatures: exploratoryMatches,
      fresh30DayMatchesWithAllEighteenFeatures: freshMatches,
      strictVerifiedMatches: strictMatches,
    },
    stagedAlternative: {
      description:
        "Score the features already computable from cached snapshots. Add a new snapshot only for a season and freshness gap that the coverage report shows is empty, and only under a separate authorization.",
      reuseCachedSnapshotWhen: [
        "The cached snapshot is for the same competition and season as the fixture.",
        "Its selection instant is strictly before the prediction cutoff.",
        "Its age is inside the freshness threshold chosen for that experiment.",
        "The pager for that snapshot is complete.",
      ],
      doNotAssumePreseasonPopulation: true,
      requestsExecuted: 0,
    },
    pageOneChecksumSkipsLaterPages: false,
  };
}
