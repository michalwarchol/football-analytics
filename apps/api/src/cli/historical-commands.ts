import { config } from "dotenv";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPrismaClient } from "@football-analytics/database";
import { DEMO_API_KEY } from "../ingestion/ingest.js";
import { FootyStatsClient, isAuthenticationStatus, ProviderRequestError } from "../ingestion/footystats/client.js";
import { readHistoricalImportConfig } from "../ingestion/historical/config.js";
import { buildDiscoveryManifest } from "../ingestion/historical/discovery.js";
import { buildCoverageReport, formatCoverageReport } from "../ingestion/historical/coverage.js";
import { buildImportPlan, runHistoricalBackfill } from "../ingestion/historical/engine.js";
import type { SeasonDiscoveryManifest } from "../ingestion/historical/discovery.js";
import { jsonLogger } from "../ingestion/types.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

export function loadRepoEnv(): void {
  config({ path: path.join(repoRoot, ".env") });
}

export function repoPath(...parts: string[]): string {
  return path.join(repoRoot, ...parts);
}

export function commandArgs(argv: string[]): string[] {
  const args = [...argv];
  while (args[0] === "--") {
    args.shift();
  }
  return args;
}

export async function readManifest(filePath: string): Promise<SeasonDiscoveryManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  } catch {
    throw new Error(`Season discovery manifest was not found or is not JSON: ${filePath}. Run pnpm data:footystats:discover first.`);
  }
  if (!parsed || typeof parsed !== "object" || !("competitions" in parsed)) {
    throw new Error("Season discovery manifest does not contain competitions.");
  }
  return parsed as SeasonDiscoveryManifest;
}

export async function discoverCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/historical-import.json") },
      output: { type: "string", default: repoPath("data/footystats/season-discovery.json") },
    },
  });
  const importConfig = await readHistoricalImportConfig(values.config);
  const apiKey = process.env.FOOTYSTATS_API_KEY?.trim() || DEMO_API_KEY;
  const client = new FootyStatsClient({
    apiKey,
    baseUrl: process.env.FOOTYSTATS_BASE_URL,
    timeoutMs: importConfig.timeoutMs,
    maxRetries: importConfig.maxRetries,
    minIntervalMs: importConfig.minIntervalMs,
    maxConcurrency: 1,
    logger: jsonLogger,
  });
  let leagues: unknown[];
  let retrievedAt: string;
  try {
    const fetched = await client.fetchLeagueList();
    leagues = fetched.matches;
    retrievedAt = fetched.fetchedAt;
  } catch (error) {
    if (error instanceof ProviderRequestError && isAuthenticationStatus(error.status)) {
      console.error(
        "FootyStats league-list rejected this key. Season discovery was not invented. A subscription may be required for this key.",
      );
      return 1;
    }
    const message = error instanceof Error ? error.message : "Season discovery failed";
    console.error(message);
    return 1;
  }
  const manifest = buildDiscoveryManifest({ leagues, config: importConfig, retrievedAt });
  await mkdir(path.dirname(values.output), { recursive: true });
  await writeFile(values.output, `${JSON.stringify(manifest, null, 2)}\n`);
  const available = manifest.competitions.reduce(
    (sum, competition) => sum + competition.seasons.filter((season) => season.availability === "AVAILABLE").length,
    0,
  );
  const unavailable = manifest.competitions.reduce(
    (sum, competition) => sum + competition.seasons.filter((season) => season.availability === "UNAVAILABLE").length,
    0,
  );
  console.log(
    JSON.stringify(
      {
        output: values.output,
        competitions: manifest.competitions.length,
        availableSeasons: available,
        unavailableSeasons: unavailable,
        ambiguous: manifest.competitions.filter((competition) => competition.availability === "AMBIGUOUS").map((competition) => competition.name),
        keySource: process.env.FOOTYSTATS_API_KEY?.trim() ? "FOOTYSTATS_API_KEY" : "documented example key",
      },
      null,
      2,
    ),
  );
  return 0;
}

export async function planCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/historical-import.json") },
      manifest: { type: "string", default: repoPath("data/footystats/season-discovery.json") },
      competition: { type: "string", multiple: true },
      season: { type: "string", multiple: true },
    },
  });
  const importConfig = await readHistoricalImportConfig(values.config);
  const manifest = await readManifest(values.manifest);
  const prisma = createPrismaClient();
  try {
    const source = await prisma.dataSource.findUnique({ where: { identifier: "footystats" } });
    const plan = await buildImportPlan(prisma, {
      config: importConfig,
      manifest,
      dataSourceId: source?.id ?? null,
      competitionNames: values.competition,
      seasonNames: values.season,
    });
    console.log(JSON.stringify(plan, null, 2));
    return plan.blocked ? 2 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

export async function backfillCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/historical-import.json") },
      manifest: { type: "string", default: repoPath("data/footystats/season-discovery.json") },
      competition: { type: "string", multiple: true },
      season: { type: "string", multiple: true },
      "dry-run": { type: "boolean", default: false },
      execute: { type: "boolean", default: false },
    },
  });
  if (values.execute && values["dry-run"]) {
    console.error("Pass either --execute or --dry-run.");
    return 2;
  }
  const execute = values.execute === true;
  const importConfig = await readHistoricalImportConfig(values.config);
  const manifest = await readManifest(values.manifest);
  const prisma = createPrismaClient();
  const abort = new AbortController();
  const onInterrupt = (): void => {
    abort.abort();
    console.error("Interrupt received. The current season will not be marked complete.");
  };
  process.on("SIGINT", onInterrupt);
  try {
    if (!execute) {
      const report = await runHistoricalBackfill(prisma, {
        config: importConfig,
        manifest,
        execute: false,
        source: {
          fetchSeasonMatches() {
            throw new Error("Dry run tried to call league-matches.");
          },
        },
        competitionNames: values.competition,
        seasonNames: values.season,
        logger: jsonLogger,
      });
      console.log(JSON.stringify(report.plan, null, 2));
      console.log("Dry run only. Pass --execute to import. No league-matches request was sent.");
      return report.plan.blocked ? 2 : 0;
    }
    const apiKey = process.env.FOOTYSTATS_API_KEY?.trim();
    if (!apiKey) {
      console.error("FOOTYSTATS_API_KEY is not set. Refusing to import historical seasons with the public example key.");
      return 2;
    }
    const client = new FootyStatsClient({
      apiKey,
      baseUrl: process.env.FOOTYSTATS_BASE_URL,
      timeoutMs: importConfig.timeoutMs,
      maxRetries: importConfig.maxRetries,
      minIntervalMs: importConfig.minIntervalMs,
      maxConcurrency: importConfig.maxConcurrency,
      logger: jsonLogger,
    });
    const report = await runHistoricalBackfill(prisma, {
      config: importConfig,
      manifest,
      execute: true,
      source: client,
      competitionNames: values.competition,
      seasonNames: values.season,
      signal: abort.signal,
      logger: jsonLogger,
    });
    console.log(JSON.stringify({ estimatedLeagueMatchRequests: report.plan.estimatedLeagueMatchRequests, estimateBasis: report.plan.estimateBasis, results: report.results, stoppedReason: report.stoppedReason }, null, 2));
    return report.results.some((result) => result.status === "FAILED" || result.status === "PARTIAL") || report.stoppedReason ? 1 : 0;
  } finally {
    process.off("SIGINT", onInterrupt);
    await prisma.$disconnect();
  }
}

export async function coverageCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      manifest: { type: "string", default: repoPath("data/footystats/season-discovery.json") },
      output: { type: "string", default: repoPath("data/footystats/coverage-report.json") },
    },
  });
  let manifest: SeasonDiscoveryManifest | null = null;
  try {
    manifest = await readManifest(values.manifest);
  } catch {
    manifest = null;
  }
  const prisma = createPrismaClient();
  try {
    const report = await buildCoverageReport(prisma, { manifest });
    await mkdir(path.dirname(values.output), { recursive: true });
    await writeFile(values.output, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(formatCoverageReport(report));
    console.log(`JSON: ${values.output}`);
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}
