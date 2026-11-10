import type { ExperimentSnapshot, ValidationCheck, ValidationStatus } from "./types.js";

/**
 * Research labels for this experiment. CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION is not a
 * production provenance and is never written to PlayerSeasonStatistics or a training set.
 * A working max_time parameter does not create a contemporaneous observation.
 */
export const HISTORICAL_TRUST_LEVELS = [
  {
    id: "CURRENT_OBSERVATION",
    production: true,
    persistedByThisExperiment: false,
    researchOnly: false,
    description: "The stored current-season observation. It is not reclassified as historical.",
  },
  {
    id: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    production: true,
    persistedByThisExperiment: true,
    researchOnly: false,
    description: "max_time was requested and the provider did not supply a publication time. The file stays unverified.",
  },
  {
    id: "CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION",
    production: false,
    persistedByThisExperiment: false,
    researchOnly: true,
    description: "Proposed only after complete pages pass the chronological checks. It is not stored and it is not a publication time.",
  },
  {
    id: "VERIFIED_CONTEMPORANEOUS_OBSERVATION",
    production: false,
    persistedByThisExperiment: false,
    researchOnly: false,
    description: "Requires a provider publication time strictly before the cutoff. max_time does not grant this label, and no publication time is invented.",
  },
] as const;

export type ResearchTrustLabel = (typeof HISTORICAL_TRUST_LEVELS)[number]["id"];

const CHRONOLOGICAL_CHECK_IDS = [
  "unexpected_cumulative_decreases",
  "players_before_first_known_appearance",
  "transfers_before_actual_dates",
  "matches_after_requested_cutoff",
  "appearance_chronology_plausible",
  "future_match_inclusion",
  "team_membership_dated_evidence",
] as const;

export interface TrustAssignment {
  label: ExperimentSnapshot["label"];
  persistedProvenance: ExperimentSnapshot["provenance"];
  researchLabel: ResearchTrustLabel;
  contemporaneous: false;
  publicationTimestampFabricated: false;
}

export function assignResearchTrust(input: {
  snapshots: ExperimentSnapshot[];
  checks: ValidationCheck[];
  completeSeasonCoverage: boolean;
  publishedBeforeCutoff: ValidationStatus;
}): {
  levels: typeof HISTORICAL_TRUST_LEVELS;
  assignments: TrustAssignment[];
  publicationTimestampsFabricated: false;
  eligibleForTraining: false;
  eligibleForProductionPersistence: false;
} {
  const chronological = chronologicalStatus(input.checks);
  return {
    levels: HISTORICAL_TRUST_LEVELS,
    assignments: input.snapshots.map((snapshot) => assignment(snapshot, chronological, input.completeSeasonCoverage, input.publishedBeforeCutoff)),
    publicationTimestampsFabricated: false,
    eligibleForTraining: false,
    eligibleForProductionPersistence: false,
  };
}

function assignment(
  snapshot: ExperimentSnapshot,
  chronological: ValidationStatus,
  completeSeasonCoverage: boolean,
  publishedBeforeCutoff: ValidationStatus,
): TrustAssignment {
  if (snapshot.label === "C" || snapshot.provenance === "CURRENT_OBSERVATION") {
    return {
      label: snapshot.label,
      persistedProvenance: "CURRENT_OBSERVATION",
      researchLabel: "CURRENT_OBSERVATION",
      contemporaneous: false,
      publicationTimestampFabricated: false,
    };
  }
  const published =
    publishedBeforeCutoff === "PASS" &&
    snapshot.publishedAt !== null &&
    snapshot.requestedCutoff !== null &&
    Date.parse(snapshot.publishedAt) < Date.parse(snapshot.requestedCutoff);
  if (published) {
    return {
      label: snapshot.label,
      persistedProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
      researchLabel: "VERIFIED_CONTEMPORANEOUS_OBSERVATION",
      contemporaneous: false,
      publicationTimestampFabricated: false,
    };
  }
  if (completeSeasonCoverage && chronological === "PASS") {
    return {
      label: snapshot.label,
      persistedProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
      researchLabel: "CHRONOLOGICALLY_VALIDATED_RECONSTRUCTION",
      contemporaneous: false,
      publicationTimestampFabricated: false,
    };
  }
  return {
    label: snapshot.label,
    persistedProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    researchLabel: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    contemporaneous: false,
    publicationTimestampFabricated: false,
  };
}

function chronologicalStatus(checks: ValidationCheck[]): ValidationStatus {
  const relevant = CHRONOLOGICAL_CHECK_IDS.map((id) => checks.find((check) => check.id === id)?.status ?? "UNVERIFIED");
  if (relevant.some((status) => status === "FAIL")) {
    return "FAIL";
  }
  if (relevant.every((status) => status === "PASS")) {
    return "PASS";
  }
  if (relevant.some((status) => status === "PARTIAL" || status === "PASS")) {
    return "PARTIAL";
  }
  return "UNVERIFIED";
}
