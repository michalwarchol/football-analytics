import { createHash } from "node:crypto";
import type { ValidationIssue } from "./types.js";

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

export function checksumPayload(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

export function optionalNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function readCount(
  record: Record<string, unknown>,
  field: string,
  issues: ValidationIssue[],
  externalId: string,
): number | null {
  if (!(field in record) || record[field] === null || record[field] === undefined || record[field] === "") {
    return null;
  }
  const parsed = optionalNumber(record[field]);
  if (parsed === null || parsed < 0 || !Number.isInteger(parsed)) {
    issues.push({
      code: "invalid_statistic",
      message: `${field} must be a non-negative integer when it is present`,
      externalId,
      field,
    });
    return null;
  }
  return parsed;
}

export function readDecimalStat(
  record: Record<string, unknown>,
  field: string,
  issues: ValidationIssue[],
  externalId: string,
  bounds?: { min: number; max: number },
): number | null {
  if (!(field in record) || record[field] === null || record[field] === undefined || record[field] === "") {
    return null;
  }
  const parsed = optionalNumber(record[field]);
  if (parsed === null || parsed < (bounds?.min ?? 0) || (bounds?.max !== undefined && parsed > bounds.max)) {
    issues.push({
      code: "invalid_statistic",
      message: bounds
        ? `${field} must be between ${bounds.min} and ${bounds.max} when it is present`
        : `${field} must be a non-negative number when it is present`,
      externalId,
      field,
    });
    return null;
  }
  return parsed;
}

export function readGoals(value: unknown): number | null | "invalid" {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return "invalid";
}

const MIN_KICKOFF_MS = Date.UTC(1900, 0, 1);
const MAX_KICKOFF_MS = Date.UTC(2100, 0, 1);

export function parseKickoff(value: unknown): Date | null {
  const parsed = optionalNumber(value);
  if (parsed === null) {
    return null;
  }
  const millis = parsed > 10_000_000_000 ? parsed : parsed * 1000;
  if (millis < MIN_KICKOFF_MS || millis > MAX_KICKOFF_MS) {
    return null;
  }
  return new Date(millis);
}

export function blankToNull(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function issue(
  code: ValidationIssue["code"],
  message: string,
  externalId?: string,
  field?: string,
): ValidationIssue {
  return { code, message, ...(externalId ? { externalId } : {}), ...(field ? { field } : {}) };
}
