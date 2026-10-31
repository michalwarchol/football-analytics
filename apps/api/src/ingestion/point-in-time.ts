export type KickoffPrecision = "INSTANT" | "DATE_ONLY" | "CLOCK_WITHOUT_ZONE";
export type HistoricalAvailability = "PUBLISHED" | "UNKNOWN" | "RECONSTRUCTED";

/** Only an INSTANT kickoff is a verified UTC cutoff. DATE_ONLY and CLOCK_WITHOUT_ZONE are not. */
export function kickoffIsVerifiedInstant(precision: KickoffPrecision): boolean {
  return precision === "INSTANT";
}

/**
 * A team snapshot is usable before a cutoff only when the source published it before that cutoff
 * and the described state is also strictly before the cutoff.
 * UNKNOWN and RECONSTRUCTED rows are never usable. A null publication time is never usable.
 */
export function snapshotUsableBeforeCutoff(input: {
  asOf: Date;
  publishedAt: Date | null;
  availability: HistoricalAvailability;
  cutoff: Date;
}): boolean {
  if (input.availability !== "PUBLISHED" || input.publishedAt === null) {
    return false;
  }
  return input.asOf.getTime() < input.cutoff.getTime() && input.publishedAt.getTime() < input.cutoff.getTime();
}

/** Historical odds with unverified capture time are excluded from point-in-time backtesting. */
export function oddsUsableBeforeCutoff(input: {
  timingKnown: boolean;
  capturedAt: Date;
  cutoff: Date;
}): boolean {
  return input.timingKnown && input.capturedAt.getTime() < input.cutoff.getTime();
}
