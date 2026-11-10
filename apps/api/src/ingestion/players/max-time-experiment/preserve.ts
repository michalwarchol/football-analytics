import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../normalize.js";
import type { PagePagination } from "./types.js";

export interface PreservedExperimentResponse {
  provider: "footystats";
  seasonId: string;
  label: "A" | "B";
  requestedCutoff: string;
  maxTimeParameter: string;
  maxTimeFormat: "unix_seconds";
  fetchedAt: string;
  classification: "RECONSTRUCTED_HISTORICAL_SNAPSHOT";
  semantics: "UNVERIFIED";
  payload: unknown;
  checksum: string;
  requestParameters: {
    season_id: string;
    page: number;
    include: "stats";
    max_time: string;
  };
  pagination: PagePagination | null;
  productionTablesWritten: false;
}

export async function preserveExperimentResponse(
  directory: string,
  record: PreservedExperimentResponse,
): Promise<{ path: string; written: boolean }> {
  if (!/^[a-f0-9]{64}$/.test(record.checksum)) {
    throw new Error("The experiment response checksum is not a SHA-256 hex digest. The file was not written.");
  }
  if (record.checksum !== sha256(record.payload)) {
    throw new Error("The experiment response checksum does not match the payload. The file was not written.");
  }
  if (record.classification !== "RECONSTRUCTED_HISTORICAL_SNAPSHOT" || record.semantics !== "UNVERIFIED") {
    throw new Error("A historical experiment response stays reconstructed and unverified. The file was not written.");
  }
  if (record.productionTablesWritten !== false || !Number.isInteger(record.requestParameters.page) || record.requestParameters.page < 1) {
    throw new Error("The experiment file refused a production write or a page below 1.");
  }
  await mkdir(directory, { recursive: true });
  const filePath = path.join(
    directory,
    `${record.label}-${record.maxTimeParameter}-page${record.requestParameters.page}-${record.checksum}.json`,
  );
  try {
    await writeFile(filePath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return { path: filePath, written: true };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      return { path: filePath, written: false };
    }
    throw error;
  }
}
