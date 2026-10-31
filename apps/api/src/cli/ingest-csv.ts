import { config } from "dotenv";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPrismaClient } from "@football-analytics/database";
import { ingestCsv } from "../ingestion/ingest.js";
import type { CsvColumnMapping } from "../ingestion/csv/normalize.js";
import { jsonLogger } from "../ingestion/types.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
config({ path: path.join(repoRoot, ".env") });

const { values } = parseArgs({
  options: {
    file: { type: "string" },
    mapping: { type: "string" },
    "competition-id": { type: "string" },
    "competition-name": { type: "string" },
    country: { type: "string" },
    type: { type: "string", default: "LEAGUE" },
    "season-id": { type: "string" },
    "season-name": { type: "string" },
    "date-order": { type: "string", default: "DMY" },
    source: { type: "string", default: "football-data-co-uk" },
  },
});

const file = required(values.file, "--file");
const mappingPath = required(values.mapping, "--mapping");
const dateOrder = values["date-order"];
if (dateOrder !== "DMY" && dateOrder !== "MDY" && dateOrder !== "YMD") {
  throw new Error("--date-order must be DMY, MDY, or YMD");
}
const competitionType = values.type;
if (
  competitionType !== "LEAGUE" &&
  competitionType !== "CUP" &&
  competitionType !== "INTERNATIONAL" &&
  competitionType !== "OTHER"
) {
  throw new Error("--type must be LEAGUE, CUP, INTERNATIONAL, or OTHER");
}

const mapping = JSON.parse(await readFile(mappingPath, "utf8")) as CsvColumnMapping;
const csvText = await readFile(file, "utf8");
const sourceIdentifier = values.source ?? "football-data-co-uk";
const prisma = createPrismaClient();

try {
  const result = await ingestCsv(
    prisma,
    {
      csvText,
      mapping,
      dateOrder,
      competition: {
        externalId: required(values["competition-id"], "--competition-id"),
        name: required(values["competition-name"], "--competition-name"),
        country: required(values.country, "--country"),
        type: competitionType,
      },
      season: {
        externalId: required(values["season-id"], "--season-id"),
        name: required(values["season-name"], "--season-name"),
      },
      source: {
        identifier: sourceIdentifier,
        name: sourceIdentifier === "manual" ? "Manual import" : "Football-Data.co.uk",
      },
    },
    jsonLogger,
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "FAILED") {
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}

function required(value: string | undefined, flag: string): string {
  if (!value?.trim()) {
    throw new Error(`${flag} is required`);
  }
  return value.trim();
}
