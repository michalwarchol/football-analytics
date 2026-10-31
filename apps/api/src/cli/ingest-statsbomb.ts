import { config } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPrismaClient } from "@football-analytics/database";
import { ingestStatsBomb, readJsonFile } from "../ingestion/ingest.js";
import { jsonLogger } from "../ingestion/types.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
config({ path: path.join(repoRoot, ".env") });

const OPEN_DATA_BASE = "https://raw.githubusercontent.com/statsbomb/open-data/master/data";

const { values } = parseArgs({
  options: {
    sample: { type: "boolean", default: false },
    competitions: { type: "string" },
    matches: { type: "string" },
    "competition-id": { type: "string" },
    "season-id": { type: "string" },
    remote: { type: "boolean", default: false },
  },
});

const prisma = createPrismaClient();

try {
  const payload = await loadPayload();
  jsonLogger.info("StatsBomb import started", {
    competitions: Array.isArray(payload.competitions) ? payload.competitions.length : 0,
    matches: Array.isArray(payload.matches) ? payload.matches.length : 0,
    attribution: "Data from StatsBomb Open Data must be credited to StatsBomb when published.",
  });
  const results = await ingestStatsBomb(prisma, payload, jsonLogger);
  console.log(JSON.stringify(results, null, 2));
  if (results.some((result) => result.status === "FAILED")) {
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}

async function loadPayload(): Promise<{ competitions?: unknown[]; matches?: unknown[] }> {
  if (values.sample) {
    jsonLogger.info("Loading the local StatsBomb structural sample. This file is not a dump of the open-data repository.");
    const samplePath = path.join(apiRoot, "fixtures/statsbomb-sample.json");
    const sample = (await readJsonFile(samplePath)) as { competitions?: unknown[]; matches?: unknown[] };
    return sample;
  }
  if (values.remote) {
    const competitions = (await fetchJson(`${OPEN_DATA_BASE}/competitions.json`)) as unknown[];
    let matches: unknown[] | undefined;
    if (values["competition-id"] && values["season-id"]) {
      matches = (await fetchJson(
        `${OPEN_DATA_BASE}/matches/${values["competition-id"]}/${values["season-id"]}.json`,
      )) as unknown[];
    }
    return { competitions, ...(matches ? { matches } : {}) };
  }
  if (!values.competitions && !values.matches) {
    throw new Error("Pass --sample, --remote, or at least one of --competitions and --matches");
  }
  const competitions = values.competitions ? ((await readJsonFile(values.competitions)) as unknown[]) : undefined;
  const matches = values.matches ? ((await readJsonFile(values.matches)) as unknown[]) : undefined;
  return { ...(competitions ? { competitions } : {}), ...(matches ? { matches } : {}) };
}

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) {
    throw new Error(`StatsBomb open data request failed (${response.status}) for ${url}`);
  }
  return response.json() as Promise<unknown>;
}
