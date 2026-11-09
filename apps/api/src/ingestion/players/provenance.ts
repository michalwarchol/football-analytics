export type PlayerSnapshotProvenance =
  | "VERIFIED_HISTORICAL_SNAPSHOT"
  | "RECONSTRUCTED_HISTORICAL_SNAPSHOT"
  | "CURRENT_OBSERVATION"
  | "UNKNOWN_PROVENANCE";

/**
 * A max_time response is reconstructed until a later authorized call proves the provider
 * published those figures at that time. No publication timestamp was found in the reviewed schema.
 */
export function classifyPlayerProvenance(input: {
  maxTime: Date | null;
  currentSeason: boolean;
  publishedAt: Date | null;
}): PlayerSnapshotProvenance {
  if (input.publishedAt) {
    return input.maxTime ? "VERIFIED_HISTORICAL_SNAPSHOT" : "CURRENT_OBSERVATION";
  }
  if (input.maxTime) {
    return "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
  }
  if (input.currentSeason) {
    return "CURRENT_OBSERVATION";
  }
  return "UNKNOWN_PROVENANCE";
}

export function playerSnapshotUsableBeforeCutoff(input: {
  provenance: PlayerSnapshotProvenance;
  asOf: Date | null;
  publishedAt: Date | null;
  firstObservedAt: Date;
  cutoff: Date;
}): { usable: boolean; reason: string } {
  if (input.provenance === "RECONSTRUCTED_HISTORICAL_SNAPSHOT") {
    return { usable: false, reason: "reconstructed_snapshot_is_not_a_contemporaneous_observation" };
  }
  if (input.provenance === "UNKNOWN_PROVENANCE") {
    return { usable: false, reason: "publication_time_unknown" };
  }
  if (input.provenance === "VERIFIED_HISTORICAL_SNAPSHOT") {
    if (!input.publishedAt || !input.asOf) {
      return { usable: false, reason: "verified_label_without_timestamps" };
    }
    if (input.publishedAt.getTime() >= input.cutoff.getTime() || input.asOf.getTime() >= input.cutoff.getTime()) {
      return { usable: false, reason: "not_strictly_before_cutoff" };
    }
    return { usable: true, reason: "verified_publication_before_cutoff" };
  }
  if (input.firstObservedAt.getTime() >= input.cutoff.getTime()) {
    return { usable: false, reason: "first_observed_at_or_after_cutoff" };
  }
  if (input.asOf && input.asOf.getTime() >= input.cutoff.getTime()) {
    return { usable: false, reason: "snapshot_as_of_not_before_cutoff" };
  }
  if (!input.publishedAt) {
    return { usable: false, reason: "current_observation_has_no_publication_time" };
  }
  if (input.publishedAt.getTime() >= input.cutoff.getTime()) {
    return { usable: false, reason: "published_at_or_after_cutoff" };
  }
  return { usable: true, reason: "current_observation_published_before_cutoff" };
}

export function snapshotContainsLaterMatch(input: {
  lastMatchAt: Date | null;
  requestedCutoff: Date | null;
}): boolean {
  if (!input.lastMatchAt || !input.requestedCutoff) {
    return false;
  }
  return input.lastMatchAt.getTime() > input.requestedCutoff.getTime();
}
