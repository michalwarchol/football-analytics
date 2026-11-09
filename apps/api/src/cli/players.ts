import { createPrismaClient, type PrismaClient } from "@football-analytics/database";
import { parseArgs } from "node:util";
import { commandArgs, loadRepoEnv, repoPath } from "./historical-commands.js";
import { readPlayerIngestionConfig } from "../ingestion/players/config.js";
import { runPlayerImport, type PlayerPageSource } from "../ingestion/players/import.js";
import { buildPlayerPlan, readManifestFile, type PlannedPlayerSeason } from "../ingestion/players/plan.js";
import { buildPlayerCoverage, buildPlayerHealth, writePlayerCoverage } from "../ingestion/players/report.js";
import { FootyStatsClient } from "../ingestion/footystats/client.js";

const command = process.argv[2];
const code = await run(command, process.argv.slice(3));
process.exitCode = code;

async function run(name: string | undefined, argv: string[]): Promise<number> {
  if (name !== "plan" && name !== "health" && name !== "sync" && name !== "coverage" && name !== "inspect") {
    console.error("Use plan, health, sync, coverage, or inspect.");
    return 2;
  }
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/player-ingestion.json") },
      execute: { type: "boolean", default: false },
      league: { type: "string" },
      season: { type: "string" },
    },
  });
  const config = await readPlayerIngestionConfig(values.config);
  const scoped = {
    ...config,
    competitions: values.league
      ? config.competitions.filter((competition) => competition.name === values.league)
      : config.competitions,
    seasons: values.season ? config.seasons.filter((season) => season === values.season) : config.seasons,
  };
  if ((values.league && scoped.competitions.length === 0) || (values.season && scoped.seasons.length === 0)) {
    console.error("The requested league or season is not in the player ingestion config.");
    return 2;
  }
  const leagueManifest = await readManifestFile(repoPath(scoped.leagueManifest));
  const currentManifest = await readManifestFile(repoPath(scoped.currentManifest));
  if (name === "plan") {
    if (values.execute) {
      console.error("data:players:plan never calls the provider and never writes player rows.");
      return 2;
    }
    const plan = await planWithDatabase(scoped, leagueManifest, currentManifest);
    console.log(JSON.stringify(plan, null, 2));
    return 0;
  }
  const prisma = createPrismaClient();
  try {
    if (name === "health" || name === "inspect") {
      if (values.execute) {
        console.error("data:players:health only reads the database. It does not call FootyStats.");
        return 2;
      }
      const health = await buildPlayerHealth(prisma);
      console.log(JSON.stringify(health, null, 2));
      return 0;
    }
    if (name === "coverage") {
      if (values.execute) {
        console.error("data:players:coverage only reads stored data and manifests. It does not call FootyStats.");
        return 2;
      }
      const report = await buildPlayerCoverage({
        prisma,
        leagueManifest,
        currentManifest,
        currentSeason: scoped.currentSeason,
        generatedAt: new Date().toISOString(),
      });
      const written = await writePlayerCoverage(report, repoPath("services/ml/artifacts/player_data/reports"));
      console.log(JSON.stringify({ json: written.jsonPath, markdown: written.markdownPath, providerRequests: 0, imported: report.imported }, null, 2));
      return 0;
    }
    const plan = await planWithDatabase(scoped, leagueManifest, currentManifest, prisma);
    if (!values.execute || !scoped.enabled) {
      const preview = await runPlayerImport(prisma, { config: scoped, planRows: plan.selected, execute: false, source: forbiddenSource() });
      console.log(JSON.stringify({ plan, import: preview, providerRequests: 0 }, null, 2));
      console.log("Dry run only. No league-players request was sent. Set enabled to true and pass --execute to import.");
      return 0;
    }
    const apiKey = process.env.FOOTYSTATS_API_KEY?.trim();
    if (!apiKey) {
      console.error("FOOTYSTATS_API_KEY is not set. No player request was sent.");
      return 2;
    }
    const client = new FootyStatsClient({
      apiKey,
      baseUrl: process.env.FOOTYSTATS_BASE_URL,
      timeoutMs: scoped.timeoutMs,
      maxRetries: scoped.maxRetries,
      minIntervalMs: scoped.minIntervalMs,
      maxConcurrency: 1,
    });
    const result = await runPlayerImport(prisma, {
      config: scoped,
      planRows: plan.selected,
      execute: true,
      source: {
        async fetchLeaguePlayers(request) {
          const body = await client.leaguePlayers(request);
          return { data: body.data, pager: body.pager, fetchedAt: new Date().toISOString() };
        },
      },
    });
    console.log(JSON.stringify({ providerRequests: result.providerRequests, results: result.results }, null, 2));
    return result.results.some((item) => item.status === "FAILED") ? 1 : 0;
  } finally {
    await prisma.$disconnect();
  }
}

async function planWithDatabase(
  config: Parameters<typeof buildPlayerPlan>[0]["config"],
  leagueManifest: Parameters<typeof buildPlayerPlan>[0]["leagueManifest"],
  currentManifest: Parameters<typeof buildPlayerPlan>[0]["currentManifest"],
  existing?: PrismaClient,
): Promise<ReturnType<typeof buildPlayerPlan>> {
  const base = buildPlayerPlan({ config, leagueManifest, currentManifest });
  const prisma = existing ?? (process.env.DATABASE_URL ? createPrismaClient() : null);
  if (!prisma) {
    return base;
  }
  const owned = !existing;
  try {
    const internalSeasonIds = new Map<string, string | null>();
    for (const row of base.selected) {
      internalSeasonIds.set(`${row.country}::${row.competitionName}::${row.seasonName}`, await findSeasonId(prisma, row));
    }
    return buildPlayerPlan({ config, leagueManifest, currentManifest, internalSeasonIds });
  } finally {
    if (owned) {
      await prisma.$disconnect();
    }
  }
}

async function findSeasonId(prisma: PrismaClient, row: PlannedPlayerSeason): Promise<string | null> {
  if (!row.providerSeasonId) {
    return null;
  }
  const mapping = await prisma.providerEntityMapping.findFirst({
    where: { entityType: "SEASON", externalId: row.providerSeasonId, season: { name: row.seasonName, competition: { name: row.competitionName, country: row.country } } },
    select: { seasonId: true },
  });
  return mapping?.seasonId ?? null;
}

function forbiddenSource(): PlayerPageSource {
  return {
    async fetchLeaguePlayers() {
      throw new Error("The dry run tried to call the provider.");
    },
  };
}
