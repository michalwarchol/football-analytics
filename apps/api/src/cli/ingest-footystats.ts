import { config } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPrismaClient } from "@football-analytics/database";
import { DEMO_API_KEY, DEMO_SEASON_ID, ingestFootyStatsSeason } from "../ingestion/ingest.js";
import { jsonLogger } from "../ingestion/types.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
config({ path: path.join(repoRoot, ".env") });

const { values } = parseArgs({
  options: {
    demo: { type: "boolean", default: false },
    "season-id": { type: "string" },
    "competition-id": { type: "string" },
    "competition-name": { type: "string" },
    country: { type: "string" },
    type: { type: "string", default: "LEAGUE" },
    "season-name": { type: "string" },
  },
});

const demo = values.demo === true;
const competitionType = parseCompetitionType(values.type);
const prisma = createPrismaClient();

try {
  const result = await ingestFootyStatsSeason(prisma, {
    logger: jsonLogger,
    client: {
      apiKey: demo ? DEMO_API_KEY : requiredEnv("FOOTYSTATS_API_KEY"),
      baseUrl: process.env.FOOTYSTATS_BASE_URL,
      timeoutMs: numberEnv("FOOTYSTATS_TIMEOUT_MS", 20_000),
      maxRetries: numberEnv("FOOTYSTATS_MAX_RETRIES", 3),
      minIntervalMs: numberEnv("FOOTYSTATS_MIN_INTERVAL_MS", 350),
    },
    context: demo
      ? {
          competition: {
            externalId: "premier-league",
            name: "Premier League",
            country: "England",
            type: "LEAGUE",
          },
          seasonExternalId: DEMO_SEASON_ID,
          seasonName: "2018/2019",
          fetchedAt: new Date().toISOString(),
        }
      : {
          competition: {
            externalId: requiredFlag(values["competition-id"], "--competition-id"),
            name: requiredFlag(values["competition-name"], "--competition-name"),
            country: requiredFlag(values.country, "--country"),
            type: competitionType,
          },
          seasonExternalId: requiredFlag(values["season-id"], "--season-id"),
          ...(values["season-name"] ? { seasonName: values["season-name"] } : {}),
          fetchedAt: new Date().toISOString(),
        },
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "FAILED") {
    process.exitCode = 1;
  }
} finally {
  await prisma.$disconnect();
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is not set. The demo command does not need it; authenticated imports do.`);
  }
  return value;
}

function requiredFlag(value: string | undefined, flag: string): string {
  if (!value?.trim()) {
    throw new Error(`${flag} is required for an authenticated FootyStats import`);
  }
  return value.trim();
}

function numberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseCompetitionType(value: string | undefined): "LEAGUE" | "CUP" | "INTERNATIONAL" | "OTHER" {
  if (value === "CUP" || value === "INTERNATIONAL" || value === "OTHER" || value === "LEAGUE") {
    return value;
  }
  throw new Error("--type must be LEAGUE, CUP, INTERNATIONAL, or OTHER");
}
