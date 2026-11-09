export type AvailabilityStatus = "AVAILABLE" | "INJURED" | "SUSPENDED" | "DOUBTFUL" | "INELIGIBLE" | "UNKNOWN";

const KNOWN: Record<string, AvailabilityStatus> = {
  available: "AVAILABLE",
  fit: "AVAILABLE",
  injured: "INJURED",
  injury: "INJURED",
  out_injured: "INJURED",
  "out injured": "INJURED",
  suspended: "SUSPENDED",
  suspension: "SUSPENDED",
  out_suspended: "SUSPENDED",
  "out suspended": "SUSPENDED",
  doubtful: "DOUBTFUL",
  doubt: "DOUBTFUL",
  ineligible: "INELIGIBLE",
};

/** Maps a provider status string. Missing feed rows are not passed here and do not become AVAILABLE. */
export function mapAvailabilityStatus(providerStatus: string | null | undefined): {
  status: AvailabilityStatus;
  evidence: "PROVIDER_STATUS" | "UNKNOWN";
  providerStatus: string | null;
} {
  if (providerStatus === null || providerStatus === undefined || providerStatus.trim() === "") {
    return { status: "UNKNOWN", evidence: "UNKNOWN", providerStatus: null };
  }
  const trimmed = providerStatus.trim();
  const status = KNOWN[trimmed.toLocaleLowerCase("en")];
  if (!status) {
    return { status: "UNKNOWN", evidence: "PROVIDER_STATUS", providerStatus: trimmed };
  }
  return { status, evidence: "PROVIDER_STATUS", providerStatus: trimmed };
}
