const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export function parseInstant(value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid timestamp ${value}`);
  }
  return parsed;
}

export function toIso(epochMs: number): string {
  return new Date(epochMs).toISOString();
}

/** prediction_cutoff = kickoff - cutoffHours. Kickoff is never returned as the cutoff. */
export function predictionCutoffIso(kickoffTime: string, cutoffHours: number): string {
  if (!Number.isFinite(cutoffHours) || cutoffHours <= 0) {
    throw new Error("cutoffHours must be a positive number");
  }
  return toIso(parseInstant(kickoffTime) - cutoffHours * HOUR_MS);
}

export function utcMidnight(epochMs: number): number {
  const date = new Date(epochMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export function monthStart(epochMs: number): number {
  const date = new Date(epochMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export function addMonths(monthStartMs: number, count: number): number {
  const date = new Date(monthStartMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + count, 1);
}

/** Monday 00:00 UTC of the ISO week that contains this instant. */
export function mondayOnOrBefore(epochMs: number): number {
  const date = new Date(epochMs);
  const daysFromMonday = (date.getUTCDay() + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - daysFromMonday);
}

export function ageDays(earlierMs: number, laterMs: number): number {
  return (laterMs - earlierMs) / DAY_MS;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function percent(numerator: number, denominator: number): number | null {
  if (denominator === 0) {
    return null;
  }
  return round2((numerator / denominator) * 100);
}

export function mean(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  return total / values.length;
}

export function median(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? null;
  }
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (left === undefined || right === undefined) {
    return null;
  }
  return (left + right) / 2;
}

export const DAY_MS_EXPORT = DAY_MS;
export const HOUR_MS_EXPORT = HOUR_MS;
