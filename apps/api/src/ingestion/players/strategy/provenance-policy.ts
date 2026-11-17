import { playerSnapshotUsableBeforeCutoff, type PlayerSnapshotProvenance } from "../provenance.js";
import { ageDays, parseInstant } from "./time.js";

export interface ProspectivePage {
  page: number;
  fetchedAt: string | null;
  firstObservedAt: string | null;
  checksum: string | null;
}

export interface ProspectiveAvailabilityInput {
  kind: "PROSPECTIVE_OBSERVATION" | "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
  publishedAt: string | null;
  requestedCutoff: string | null;
  pages: ProspectivePage[];
  requiredPages: number;
  predictionCutoff: string;
  freshnessThresholdDays: number;
  lastMatchAt: string | null;
}

export interface ProspectiveAvailabilityDecision {
  researchEligible: boolean;
  reason: string;
  publishedAt: string | null;
  publishedAtFabricated: false;
  observationTime: string | null;
  requestedCutoffUsedAsObservationTime: false;
  productionEligible: boolean;
  productionReason: string;
  historicalSnapshotReclassified: false;
}

/**
 * Research-only rule for an observation this application actually received.
 * It does not write publishedAt and it does not change playerSnapshotUsableBeforeCutoff.
 */
export function assessProspectiveResearchAvailability(input: ProspectiveAvailabilityInput): ProspectiveAvailabilityDecision {
  const production = productionDecision(input);
  const base = {
    publishedAt: input.publishedAt,
    publishedAtFabricated: false as const,
    requestedCutoffUsedAsObservationTime: false as const,
    productionEligible: production.usable,
    productionReason: production.reason,
    historicalSnapshotReclassified: false as const,
  };
  if (input.kind === "RECONSTRUCTED_HISTORICAL_SNAPSHOT") {
    return {
      ...base,
      researchEligible: false,
      reason: "historical_reconstruction_is_not_reclassified",
      observationTime: null,
    };
  }
  if (!Number.isInteger(input.requiredPages) || input.requiredPages < 1) {
    return { ...base, researchEligible: false, reason: "pagination_incomplete", observationTime: null };
  }
  if (input.pages.length !== input.requiredPages) {
    return { ...base, researchEligible: false, reason: "pagination_incomplete", observationTime: null };
  }
  const pageNumbers = new Set(input.pages.map((page) => page.page));
  for (let page = 1; page <= input.requiredPages; page += 1) {
    if (!pageNumbers.has(page)) {
      return { ...base, researchEligible: false, reason: "pagination_incomplete", observationTime: null };
    }
  }
  const cutoff = parseInstant(input.predictionCutoff);
  let completion = Number.NEGATIVE_INFINITY;
  for (const page of input.pages) {
    if (!page.checksum) {
      return { ...base, researchEligible: false, reason: "checksum_missing", observationTime: null };
    }
    if (!page.fetchedAt || !page.firstObservedAt) {
      return { ...base, researchEligible: false, reason: "local_receipt_time_missing", observationTime: null };
    }
    const fetched = parseInstant(page.fetchedAt);
    const observed = parseInstant(page.firstObservedAt);
    if (fetched >= cutoff || observed >= cutoff) {
      return {
        ...base,
        researchEligible: false,
        reason: "page_received_at_or_after_prediction_cutoff",
        observationTime: null,
      };
    }
    completion = Math.max(completion, fetched, observed);
  }
  if (completion >= cutoff) {
    return { ...base, researchEligible: false, reason: "snapshot_completed_at_or_after_prediction_cutoff", observationTime: null };
  }
  const observationTime = new Date(completion).toISOString();
  if (ageDays(completion, cutoff) > input.freshnessThresholdDays) {
    return { ...base, researchEligible: false, reason: "snapshot_older_than_freshness_threshold", observationTime };
  }
  if (!input.lastMatchAt) {
    return { ...base, researchEligible: false, reason: "event_time_missing", observationTime };
  }
  if (parseInstant(input.lastMatchAt) > cutoff) {
    return { ...base, researchEligible: false, reason: "event_time_after_prediction_cutoff", observationTime };
  }
  return {
    ...base,
    researchEligible: true,
    reason: "local_receipt_of_every_required_page_is_strictly_before_the_prediction_cutoff",
    observationTime,
  };
}

function productionDecision(input: ProspectiveAvailabilityInput): { usable: boolean; reason: string } {
  const provenance: PlayerSnapshotProvenance =
    input.kind === "RECONSTRUCTED_HISTORICAL_SNAPSHOT" ? "RECONSTRUCTED_HISTORICAL_SNAPSHOT" : "CURRENT_OBSERVATION";
  const earliestObserved = input.pages
    .map((page) => page.firstObservedAt)
    .filter((value): value is string => value !== null)
    .sort()[0];
  if (!earliestObserved) {
    return { usable: false, reason: "first_observed_at_missing" };
  }
  return playerSnapshotUsableBeforeCutoff({
    provenance,
    asOf: input.requestedCutoff ? new Date(input.requestedCutoff) : null,
    publishedAt: input.publishedAt ? new Date(input.publishedAt) : null,
    firstObservedAt: new Date(earliestObserved),
    cutoff: new Date(input.predictionCutoff),
  });
}

export const PROSPECTIVE_POLICY_RULES = [
  "This policy applies only to a prospective research label. Production eligibility remains playerSnapshotUsableBeforeCutoff, which still rejects a current observation when publishedAt is null.",
  "Historical reconstructed snapshots stay RECONSTRUCTED_HISTORICAL_SNAPSHOT. A local download years later does not become a contemporaneous observation.",
  "publishedAt is stored only when the provider supplied it. This policy does not fabricate one and does not copy fetchedAt or requestedCutoff into it.",
  "requestedCutoff is the max_time that was asked for. It is not the time the bytes were available.",
  "firstObservedAt is the insert time of that checksum. Seeing the same checksum again does not move it.",
  "The observation time is the latest fetchedAt or firstObservedAt among the required pages. An earlier page is not treated as the completion time of a later page.",
  "Every required page must be complete, checksummed, and received strictly before the prediction cutoff. A page completed afterwards is not backdated.",
  "lastMatchAt must be present and at or before the prediction cutoff. A missing event time does not pass.",
  "The completed snapshot must also be inside the configured freshness threshold.",
  "A revision with a new checksum is a new observation. The previous raw response stays stored.",
] as const;
