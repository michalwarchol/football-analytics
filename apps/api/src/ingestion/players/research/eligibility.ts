import { RESEARCH_STATISTIC_FIELDS, type ResearchPlayerRecord, type ResearchStatisticField, type SeasonValidationReport } from "./schema.js";

export type ResearchSuitability = "EXPLORATORY_ANALYSIS" | "RETROSPECTIVE_AFTER_ADDITIONAL_VALIDATION";

export interface FeatureEligibility {
  field: ResearchStatisticField | "lastMatchAt";
  label: string;
  availability: {
    observations: number;
    missingObservations: number;
    zeroCount: number | null;
    cutoffs: string[];
  };
  historicalCutoffAvailability: "PRESENT_ON_RECONSTRUCTED_SNAPSHOTS" | "NO_SNAPSHOT";
  historicalPublicationEvidence: "UNVERIFIED";
  independentMatchLevelEvidence: "UNVERIFIED";
  historicalMembershipEvidence: "UNVERIFIED";
  dataLeakageRisk: "HIGH";
  researchSuitability: ResearchSuitability;
  verifiedForHistoricalPreMatchModeling: false;
  eligibleForProspectiveModeling: false;
  productionSuitability: "NOT_ELIGIBLE";
  exploratoryAnalysis: boolean;
  note: string;
}

const FIELD_LABELS: Record<ResearchStatisticField | "lastMatchAt", string> = {
  appearances: "Player appearances",
  minutesPlayed: "Player minutes",
  minutesHome: "Player home minutes",
  minutesAway: "Player away minutes",
  goals: "Player goals",
  assists: "Player assists",
  yellowCards: "Player yellow cards",
  redCards: "Player red cards",
  cleanSheets: "Player clean sheets",
  goalsConceded: "Player goals conceded",
  lastMatchAt: "Player last match timestamp",
};

const CANDIDATE_FIELDS = [
  "appearances",
  "minutesPlayed",
  "goals",
  "assists",
  "yellowCards",
  "redCards",
  "cleanSheets",
  "goalsConceded",
  "lastMatchAt",
] as const;

export function assessFeatureEligibility(input: {
  snapshots: Array<{ requestedCutoff: string; records: ResearchPlayerRecord[] }>;
  validations: SeasonValidationReport[];
}): FeatureEligibility[] {
  const decreaseFailed = input.validations.some((validation) =>
    validation.checks.some((item) => item.id === "cumulative_decreases" && item.status === "FAIL"),
  );
  return CANDIDATE_FIELDS.map((field) => assessField(field, input.snapshots, decreaseFailed));
}

function assessField(
  field: (typeof CANDIDATE_FIELDS)[number],
  snapshots: Array<{ requestedCutoff: string; records: ResearchPlayerRecord[] }>,
  decreaseFailed: boolean,
): FeatureEligibility {
  const values = snapshots.flatMap((snapshot) =>
    snapshot.records.map((record) => (field === "lastMatchAt" ? record.statistics.lastMatchAt : record.statistics[field])),
  );
  const missing = values.filter((value) => value === null).length;
  const zeros = field === "lastMatchAt" ? null : values.filter((value) => value === 0).length;
  const completeValues = missing === 0 && values.length > 0;
  const retrospective = field !== "lastMatchAt" && completeValues && !decreaseFailed;
  return {
    field,
    label: FIELD_LABELS[field],
    availability: {
      observations: values.length - missing,
      missingObservations: missing,
      zeroCount: zeros,
      cutoffs: [...new Set(snapshots.map((snapshot) => snapshot.requestedCutoff))],
    },
    historicalCutoffAvailability: snapshots.length > 0 ? "PRESENT_ON_RECONSTRUCTED_SNAPSHOTS" : "NO_SNAPSHOT",
    historicalPublicationEvidence: "UNVERIFIED",
    independentMatchLevelEvidence: "UNVERIFIED",
    historicalMembershipEvidence: "UNVERIFIED",
    dataLeakageRisk: "HIGH",
    researchSuitability: retrospective ? "RETROSPECTIVE_AFTER_ADDITIONAL_VALIDATION" : "EXPLORATORY_ANALYSIS",
    verifiedForHistoricalPreMatchModeling: false,
    eligibleForProspectiveModeling: false,
    productionSuitability: "NOT_ELIGIBLE",
    exploratoryAnalysis: values.length > 0,
    note: retrospective
      ? `${FIELD_LABELS[field]} is present on every published research row and no paired decrease was counted. Publication time and player-match evidence are still unverified, so the field is not a pre-match feature.`
      : `${FIELD_LABELS[field]} can be inspected in the research dataset. ${missing} published cells are null. Zero is not counted as missing. Publication time, player-match evidence, and dated membership are unverified.`,
  };
}

export const TRACKED_STATISTIC_FIELDS = RESEARCH_STATISTIC_FIELDS;
