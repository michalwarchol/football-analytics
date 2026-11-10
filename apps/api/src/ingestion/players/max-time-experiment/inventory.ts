import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../normalize.js";
import { CUTOFF_A, CUTOFF_B, isUnixSecondsQueryValue, maxTimeQueryValue } from "./format.js";
import type { PagePagination, SnapshotLabel } from "./types.js";

const FILE_NAME = /^([AB])-(\d+)-page(\d+)-([a-f0-9]{64})\.json$/;

export interface StoredExperimentPage {
  path: string;
  fileName: string;
  label: SnapshotLabel & ("A" | "B");
  page: number;
  seasonId: string;
  requestedCutoff: string;
  maxTimeParameter: string;
  checksum: string;
  fetchedAt: string;
  requestParameters: {
    season_id: string;
    page: number;
    include: "stats";
    max_time: string;
  };
  pagination: PagePagination | null;
  payload: unknown;
}

export interface InventoryFileAudit {
  fileName: string;
  checksum: string | null;
  checksumValid: boolean;
  problems: string[];
}

export interface ExperimentInventory {
  directory: string;
  files: InventoryFileAudit[];
  pages: StoredExperimentPage[];
  problems: string[];
}

/** Cutoffs the stored files must match. The default remains the Premier League 2026/2027 experiment. */
export interface ExperimentInventoryExpectations {
  cutoffA: string;
  cutoffB: string;
}

const CURRENT_SEASON_EXPECTATIONS: ExperimentInventoryExpectations = {
  cutoffA: CUTOFF_A,
  cutoffB: CUTOFF_B,
};

export async function loadExperimentInventory(
  directory: string,
  expectations: ExperimentInventoryExpectations = CURRENT_SEASON_EXPECTATIONS,
): Promise<ExperimentInventory> {
  let names: string[] = [];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { directory, files: [], pages: [], problems: [] };
    }
    throw error;
  }
  const files: InventoryFileAudit[] = [];
  const pages: StoredExperimentPage[] = [];
  const problems: string[] = [];
  for (const fileName of names.filter((name) => name.endsWith(".json")).sort()) {
    const audited = await auditFile(directory, fileName, expectations);
    files.push({
      fileName,
      checksum: audited.checksum,
      checksumValid: audited.checksumValid,
      problems: audited.problems,
    });
    if (audited.page && audited.problems.length === 0) {
      pages.push(audited.page);
    } else {
      problems.push(...audited.problems.map((problem) => `${fileName}: ${problem}`));
    }
  }
  const seen = new Map<string, string>();
  for (const page of pages) {
    const key = `${page.label}:${page.page}:${page.maxTimeParameter}:${page.seasonId}`;
    const previous = seen.get(key);
    if (previous) {
      const problem = `${key} is stored more than once (${previous} and ${page.fileName}). Neither file was replaced.`;
      problems.push(problem);
    } else {
      seen.set(key, page.fileName);
    }
  }
  return { directory, files, pages, problems };
}

async function auditFile(
  directory: string,
  fileName: string,
  expectations: ExperimentInventoryExpectations,
): Promise<{ checksum: string | null; checksumValid: boolean; problems: string[]; page: StoredExperimentPage | null }> {
  const problems: string[] = [];
  const match = FILE_NAME.exec(fileName);
  if (!match) {
    return { checksum: null, checksumValid: false, problems: ["The file name is not an A/B max_time page."], page: null };
  }
  const label = match[1] as "A" | "B";
  const fileMaxTime = match[2] ?? "";
  const filePage = Number(match[3]);
  const fileChecksum = match[4] ?? "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(directory, fileName), "utf8"));
  } catch {
    return { checksum: fileChecksum, checksumValid: false, problems: ["The file is not JSON and was not replaced."], page: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { checksum: fileChecksum, checksumValid: false, problems: ["The file is not an experiment record."], page: null };
  }
  const record = parsed as Record<string, unknown>;
  const checksum = typeof record.checksum === "string" ? record.checksum : null;
  const computed = sha256(record.payload);
  const checksumValid = checksum === computed && checksum === fileChecksum;
  if (!checksumValid) {
    problems.push("The checksum does not match the payload. The file was not replaced.");
  }
  const expectedCutoff = label === "A" ? expectations.cutoffA : expectations.cutoffB;
  const expectedMaxTime = maxTimeQueryValue(expectedCutoff);
  if (record.label !== label) {
    problems.push("The label does not match the file name.");
  }
  if (record.maxTimeFormat !== "unix_seconds") {
    problems.push("max_time was not stored as unix seconds.");
  }
  if (record.classification !== "RECONSTRUCTED_HISTORICAL_SNAPSHOT" || record.semantics !== "UNVERIFIED") {
    problems.push("The stored classification is not an unverified reconstruction.");
  }
  if (record.productionTablesWritten !== false) {
    problems.push("The file records a production write.");
  }
  const parameters = record.requestParameters;
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    problems.push("Request parameters are missing.");
    return { checksum, checksumValid, problems, page: null };
  }
  const request = parameters as Record<string, unknown>;
  const storedMaxTime = typeof record.maxTimeParameter === "string" ? record.maxTimeParameter : null;
  const requestMaxTime = typeof request.max_time === "string" ? request.max_time : null;
  if (typeof request.max_time !== "string" || typeof record.maxTimeParameter !== "string") {
    problems.push("max_time must be a base-10 string of UNIX seconds.");
  }
  if (request.include !== "stats" || request.page !== filePage || requestMaxTime === null || requestMaxTime !== fileMaxTime || storedMaxTime !== fileMaxTime) {
    problems.push("The stored request parameters do not match the file name.");
  }
  if (
    record.requestedCutoff !== expectedCutoff ||
    storedMaxTime !== expectedMaxTime ||
    fileMaxTime !== expectedMaxTime ||
    !isUnixSecondsQueryValue(fileMaxTime, expectedCutoff)
  ) {
    problems.push("The cutoff or max_time parameter does not match the planned experiment.");
  }
  if (typeof request.season_id !== "string" || request.season_id.length === 0) {
    problems.push("The stored season id is empty.");
  }
  if (typeof record.seasonId === "string" && record.seasonId !== request.season_id) {
    problems.push("The season id disagrees with the request parameters.");
  }
  if (problems.length > 0 || typeof request.season_id !== "string" || typeof record.fetchedAt !== "string") {
    return { checksum, checksumValid, problems, page: null };
  }
  const payload = record.payload;
  const pager = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { pager?: Record<string, unknown>; data?: unknown }).pager : undefined;
  const returnedCount = payload && typeof payload === "object" && !Array.isArray(payload) && Array.isArray((payload as { data?: unknown }).data)
    ? (payload as { data: unknown[] }).data.length
    : 0;
  return {
    checksum,
    checksumValid,
    problems,
    page: {
      path: path.join(directory, fileName),
      fileName,
      label,
      page: filePage,
      seasonId: request.season_id,
      requestedCutoff: expectedCutoff,
      maxTimeParameter: expectedMaxTime,
      checksum: checksum ?? computed,
      fetchedAt: record.fetchedAt,
      requestParameters: {
        season_id: request.season_id,
        page: filePage,
        include: "stats",
        max_time: expectedMaxTime,
      },
      pagination: pager
        ? {
            currentPage: numberOrNull(pager.current_page),
            maxPage: numberOrNull(pager.max_page),
            resultsPerPage: numberOrNull(pager.results_per_page),
            totalResults: numberOrNull(pager.total_results),
            returnedCount,
            requestedPage: filePage,
          }
        : null,
      payload,
    },
  };
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
