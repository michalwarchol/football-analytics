/**
 * FootyStats documents `max_time` as a UNIX timestamp. The league-players client sends that
 * value as a base-10 integer of UTC seconds. A live response has not confirmed the semantics.
 */
export const FOOTYSTATS_MAX_TIME_FORMAT = {
  name: "unix_seconds" as const,
  parameter: "max_time",
  unit: "seconds",
  zone: "UTC",
  encoding: "base-10 integer",
  rejects: ["milliseconds", "ISO-8601 query values", "date-only values", "offsets other than Z"],
  documentedSemantics: "statistics as of that time",
  liveSemantics: "UNVERIFIED" as const,
};

export const CUTOFF_A = "2026-10-01T00:00:00.000Z";
export const CUTOFF_B = "2026-11-01T00:00:00.000Z";
export const CURRENT_OBSERVATION_COLLECTION_DATE = "2026-11-09";

const UNIX_SECONDS_LIMIT = 10_000_000_000;
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export class MaxTimeFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaxTimeFormatError";
  }
}

export function maxTimeSeconds(cutoffIso: string): number {
  if (!UTC_INSTANT.test(cutoffIso)) {
    throw new MaxTimeFormatError(
      "max_time must be derived from a UTC instant with a Z suffix and millisecond precision. An offset, a date-only value, or a millisecond count is not the documented parameter.",
    );
  }
  const milliseconds = Date.parse(cutoffIso);
  if (!Number.isFinite(milliseconds) || milliseconds % 1000 !== 0) {
    throw new MaxTimeFormatError("max_time requires a whole UTC second.");
  }
  const seconds = milliseconds / 1000;
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds >= UNIX_SECONDS_LIMIT) {
    throw new MaxTimeFormatError("max_time is a positive UNIX second. A millisecond value was rejected.");
  }
  return seconds;
}

export function maxTimeQueryValue(cutoffIso: string): string {
  return String(maxTimeSeconds(cutoffIso));
}

export function isUnixSecondsQueryValue(value: string, cutoffIso: string): boolean {
  return value === maxTimeQueryValue(cutoffIso) && /^\d+$/.test(value);
}
