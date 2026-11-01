import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { createPrismaClient } from "@football-analytics/database";
import { FootyStatsClient, ProviderRequestError, isAuthenticationStatus } from "../ingestion/footystats/client.js";
import { buildCupCoverageReport } from "../ingestion/historical/cup-coverage.js";
import {
  historicalConfigForCups,
  parseCompetitionCatalog,
  parseCupImportConfig,
  readJsonFile,
  type CupImportConfig,
} from "../ingestion/historical/cup-config.js";
import { buildCupDiscoveryManifest, type CupDiscoveryManifest } from "../ingestion/historical/cup-discovery.js";
import { buildImportPlan, runHistoricalBackfill } from "../ingestion/historical/engine.js";
import { jsonLogger } from "../ingestion/types.js";
import { commandArgs, loadRepoEnv, repoPath } from "./historical-commands.js";

export async function discoverCupsCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/cup-import.json") },
      output: { type: "string", default: repoPath("data/footystats/cup-discovery.json") },
    },
  });
  const cupConfig = await readCupConfig(values.config);
  const catalog = await readCatalog(cupConfig, values.config);
  const apiKey = process.env.FOOTYSTATS_API_KEY?.trim();
  if (!apiKey) {
    console.error("FOOTYSTATS_API_KEY is not set. Cup discovery was not invented from names.");
    return 2;
  }
  const client = new FootyStatsClient({
    apiKey,
    baseUrl: process.env.FOOTYSTATS_BASE_URL,
    timeoutMs: cupConfig.timeoutMs,
    maxRetries: cupConfig.maxRetries,
    minIntervalMs: cupConfig.minIntervalMs,
    maxConcurrency: 1,
    logger: jsonLogger,
  });
  try {
    const fetched = await client.fetchLeagueList();
    const manifest = buildCupDiscoveryManifest({
      leagues: fetched.matches,
      catalog,
      startSeason: cupConfig.startSeason,
      endSeason: cupConfig.endSeason,
      selectedInternalNames: cupConfig.selectedCompetitions,
      retrievedAt: fetched.fetchedAt,
    });
    await mkdir(path.dirname(values.output), { recursive: true });
    await writeFile(values.output, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(JSON.stringify(summarizeDiscovery(manifest, values.output), null, 2));
    return 0;
  } catch (error) {
    if (error instanceof ProviderRequestError && isAuthenticationStatus(error.status)) {
      console.error("FootyStats league-list rejected this key. No cup identifiers were invented.");
      return 1;
    }
    console.error(error instanceof Error ? error.message : "Cup discovery failed");
    return 1;
  }
}

export async function planCupsCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/cup-import.json") },
      manifest: { type: "string", default: repoPath("data/footystats/cup-discovery.json") },
      competition: { type: "string" },
      season: { type: "string" },
      output: { type: "string", default: repoPath("data/footystats/cup-import-plan.json") },
    },
  });
  const cupConfig = await readCupConfig(values.config);
  const manifest = await readCupManifest(values.manifest);
  const plan = await planFromManifest(cupConfig, manifest, {
    competition: values.competition,
    season: values.season,
  });
  const printable = publicPlan(plan);
  await mkdir(path.dirname(values.output), { recursive: true });
  await writeFile(values.output, `${JSON.stringify(printable, null, 2)}\n`);
  console.log(JSON.stringify(printable, null, 2));
  return plan.blocked ? 2 : 0;
}

export async function importCupsCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/cup-import.json") },
      manifest: { type: "string", default: repoPath("data/footystats/cup-discovery.json") },
      competition: { type: "string" },
      season: { type: "string" },
      execute: { type: "boolean", default: false },
    },
  });
  const cupConfig = await readCupConfig(values.config);
  const manifest = await readCupManifest(values.manifest);
  const planned = await planFromManifest(cupConfig, manifest, {
    competition: values.competition,
    season: values.season,
  });
  if (!values.execute) {
    console.log(JSON.stringify(publicPlan(planned), null, 2));
    console.log("Dry run only. Pass --execute to import cup matches. No league-matches request was sent.");
    return planned.blocked ? 2 : 0;
  }
  if (planned.blocked || !planned.importConfig || !planned.engineManifest) {
    console.error(planned.blocked ?? "Cup import plan is blocked.");
    return 2;
  }
  const apiKey = process.env.FOOTYSTATS_API_KEY?.trim();
  if (!apiKey) {
    console.error("FOOTYSTATS_API_KEY is not set. Refusing to import cup seasons.");
    return 2;
  }
  const prisma = createPrismaClient();
  try {
    const client = new FootyStatsClient({
      apiKey,
      baseUrl: process.env.FOOTYSTATS_BASE_URL,
      timeoutMs: cupConfig.timeoutMs,
      maxRetries: cupConfig.maxRetries,
      minIntervalMs: cupConfig.minIntervalMs,
      maxConcurrency: cupConfig.maxConcurrency,
      logger: jsonLogger,
    });
    const report = await runHistoricalBackfill(prisma, {
      config: planned.importConfig,
      manifest: planned.engineManifest,
      execute: true,
      source: client,
      competitionNames: planned.providerNames,
      seasonNames: values.season ? [values.season] : undefined,
      logger: jsonLogger,
    });
    console.log(JSON.stringify(report, null, 2));
    return report.stoppedReason ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

export async function cupCoverageCommand(argv: string[]): Promise<number> {
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      output: { type: "string", default: repoPath("data/footystats/cup-coverage.json") },
    },
  });
  const prisma = createPrismaClient();
  try {
    const report = await buildCupCoverageReport(prisma);
    await mkdir(path.dirname(values.output), { recursive: true });
    await writeFile(values.output, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      JSON.stringify(
        {
          output: values.output,
          seasons: report.seasons.length,
          targetTeamRows: report.targetTeams.length,
          claim: report.claim,
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}

async function planFromManifest(
  cupConfig: CupImportConfig,
  manifest: CupDiscoveryManifest,
  filter: { competition?: string; season?: string },
) {
  const wanted = new Set(filter.competition ? [filter.competition] : cupConfig.selectedCompetitions);
  const selected = manifest.competitions.filter(
    (competition) => wanted.has(competition.internalName ?? "") || wanted.has(competition.name),
  );
  const ambiguous = selected.filter((competition) => competition.availability === "AMBIGUOUS").map((competition) => competition.internalName);
  const missing = selected.filter((competition) => competition.availability === "NOT_FOUND").map((competition) => competition.internalName);
  const matched = selected.filter(
    (competition) => competition.availability === "MATCHED" && competition.country && competition.competitionExternalId,
  );
  const blocked =
    ambiguous.length > 0
      ? `Ambiguous cup competitions were not planned: ${ambiguous.join(", ")}.`
      : matched.length === 0
        ? "No selected cup competition has a single provider match. Run discovery before importing."
        : null;
  if (blocked || matched.length === 0) {
    return {
      blocked: blocked ?? "No cup competitions to plan.",
      ambiguous,
      missing,
      seasons: [],
      estimatedLeagueMatchRequests: 0,
      dryRun: true,
      importConfig: null,
      engineManifest: null,
      providerNames: [] as string[],
    };
  }
  const providerNames = matched.map((competition) => competition.name);
  const importConfig = historicalConfigForCups(
    cupConfig,
    matched.map((competition) => ({ name: competition.name, country: competition.country! })),
  );
  const engineManifest: CupDiscoveryManifest = { ...manifest, competitions: matched };
  const prisma = createPrismaClient();
  try {
    const source = await prisma.dataSource.findUnique({ where: { identifier: "footystats" } });
    const plan = await buildImportPlan(prisma, {
      config: importConfig,
      manifest: engineManifest,
      dataSourceId: source?.id ?? null,
      competitionNames: providerNames,
      seasonNames: filter.season ? [filter.season] : undefined,
    });
    return {
      ...plan,
      blocked: missing.length > 0 ? `Some selected competitions were not found: ${missing.join(", ")}.` : plan.blocked,
      missing,
      ambiguous,
      importConfig,
      engineManifest,
      providerNames,
      dryRun: true,
    };
  } finally {
    await prisma.$disconnect();
  }
}

function publicPlan(plan: Awaited<ReturnType<typeof planFromManifest>>) {
  const { importConfig: _importConfig, engineManifest: _engineManifest, ...printable } = plan;
  return printable;
}

function summarizeDiscovery(manifest: CupDiscoveryManifest, output: string) {
  return {
    output,
    catalogVersion: manifest.catalogVersion,
    entitlementNote: manifest.entitlementNote,
    selected: manifest.competitions.map((competition) => ({
      internalName: competition.internalName,
      providerName: competition.providerLeagueName,
      country: competition.country,
      availability: competition.availability,
      entitlement: competition.entitlement ?? "UNKNOWN",
      availableSeasons: competition.seasons.filter((season) => season.availability === "AVAILABLE").map((season) => ({
        season: season.name,
        providerSeasonId: season.providerSeasonId,
      })),
      limitations: competition.limitations ?? [],
    })),
    notSelected: manifest.notSelected.map((competition) => ({
      internalName: competition.internalName,
      availability: competition.availability,
      country: competition.country,
      limitations: competition.limitations ?? [],
    })),
  };
}

async function readCupConfig(filePath: string): Promise<CupImportConfig> {
  return parseCupImportConfig(await readJsonFile(filePath));
}

async function readCatalog(config: CupImportConfig, configPath: string) {
  const catalogPath = path.isAbsolute(config.catalogFile) ? config.catalogFile : path.resolve(path.dirname(configPath), "..", config.catalogFile);
  const resolved = config.catalogFile.startsWith("config/") ? repoPath(config.catalogFile) : catalogPath;
  return parseCompetitionCatalog(await readJsonFile(resolved));
}

async function readCupManifest(filePath: string): Promise<CupDiscoveryManifest> {
  const parsed = await readJsonFile(filePath);
  if (!parsed || typeof parsed !== "object" || !("competitions" in parsed)) {
    throw new Error(`Cup discovery manifest was not found or is not JSON: ${filePath}. Run pnpm data:footystats:discover:cups first.`);
  }
  return parsed as CupDiscoveryManifest;
}
