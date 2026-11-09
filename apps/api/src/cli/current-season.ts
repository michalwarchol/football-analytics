import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { createPrismaClient } from "@football-analytics/database";
import { FootyStatsClient, ProviderRequestError, isAuthenticationStatus } from "../ingestion/footystats/client.js";
import { readCurrentSeasonConfig, type CurrentSeasonConfig } from "../ingestion/current/config.js";
import { buildCurrentSeasonHealth, writeCurrentSeasonHealth } from "../ingestion/current/health.js";
import { buildCurrentSeasonPlan, type CurrentSeasonPlan } from "../ingestion/current/plan.js";
import { parseHistoricalImportConfig, type HistoricalImportConfig } from "../ingestion/historical/config.js";
import { buildDiscoveryManifest, type SeasonDiscoveryManifest } from "../ingestion/historical/discovery.js";
import { runHistoricalBackfill } from "../ingestion/historical/engine.js";
import {
  historicalConfigForCups,
  parseCompetitionCatalog,
  parseCupImportConfig,
  readJsonFile,
} from "../ingestion/historical/cup-config.js";
import { buildCupDiscoveryManifest, type CupDiscoveryManifest } from "../ingestion/historical/cup-discovery.js";
import { jsonLogger } from "../ingestion/types.js";
import { playerSyncPermitted, readPlayerIngestionConfig } from "../ingestion/players/config.js";
import { runPlayerImport } from "../ingestion/players/import.js";
import { buildPlayerPlan, readManifestFile } from "../ingestion/players/plan.js";
import { commandArgs, loadRepoEnv, repoPath } from "./historical-commands.js";

const command = process.argv[2];
const code = await run(command, process.argv.slice(3));
process.exitCode = code;

async function run(name: string | undefined, argv: string[]): Promise<number> {
  if (name !== "plan" && name !== "sync" && name !== "health") {
    console.error("Use plan, sync, or health.");
    return 2;
  }
  loadRepoEnv();
  const { values } = parseArgs({
    args: commandArgs(argv),
    options: {
      config: { type: "string", default: repoPath("config/current-season.json") },
      execute: { type: "boolean", default: false },
      discover: { type: "boolean", default: false },
    },
  });
  if (name === "plan" && (values.execute || values.discover)) {
    console.error("data:current:plan never calls the provider. Use data:current:sync --execute to import.");
    return 2;
  }
  if (values.discover && !values.execute) {
    console.error("Discovery calls the provider. Pass --execute together with --discover.");
    return 2;
  }
  const config = await readCurrentSeasonConfig(values.config);
  if (name === "health") {
    if (values.execute || values.discover) {
      console.error("data:current:health only reads the database. It does not call FootyStats.");
      return 2;
    }
    const prisma = createPrismaClient();
    try {
      const report = await buildCurrentSeasonHealth(prisma, config);
      const output = repoPath("services/ml/artifacts/prospective/reports/current-season-ingestion-health.json");
      await writeCurrentSeasonHealth(report, output);
      console.log(JSON.stringify({ report: output, warnings: report.warnings, fixtures: report.leagues.map((league) => ({ competition: league.competition, fixtures: league.fixtures, latestFetchedAt: league.latestFetchedAt })) }, null, 2));
      return 0;
    } finally {
      await prisma.$disconnect();
    }
  }
  if (values.discover) {
    const discovered = await discover(config);
    if (discovered !== 0) {
      return discovered;
    }
  }
  const leagueManifest = await readOptionalManifest(repoPath(config.leagueManifest));
  const cupManifest = await readOptionalManifest(repoPath(config.cupManifest));
  const plan = buildCurrentSeasonPlan({ config, leagueManifest, cupManifest });
  if (name === "plan" || !values.execute) {
    console.log(JSON.stringify(plan, null, 2));
    console.log("Dry run only. No league-matches request was sent. Pass --execute to import the AVAILABLE rows.");
    return 0;
  }
  return execute(config, plan, leagueManifest, cupManifest);
}

async function discover(config: CurrentSeasonConfig): Promise<number> {
  const apiKey = process.env.FOOTYSTATS_API_KEY?.trim();
  if (!apiKey) {
    console.error("FOOTYSTATS_API_KEY is not set. Refusing to discover the current season with the example key.");
    return 2;
  }
  const client = new FootyStatsClient({
    apiKey,
    baseUrl: process.env.FOOTYSTATS_BASE_URL,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    minIntervalMs: config.minIntervalMs,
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
      console.error("FootyStats league-list rejected this key. No current-season fixtures were invented.");
      return 1;
    }
    console.error(error instanceof Error ? error.message : "Current-season discovery failed");
    return 1;
  }
  const leagueConfig = leagueImportConfig(config);
  const leagueManifest = buildDiscoveryManifest({ leagues, config: leagueConfig, retrievedAt });
  await writeManifest(repoPath(config.leagueManifest), leagueManifest);
  const cupFile = await readJsonFile(repoPath("config/cup-import.json"));
  const cupConfig = parseCupImportConfig(cupFile);
  const catalog = parseCompetitionCatalog(await readJsonFile(repoPath(cupConfig.catalogFile)));
  const cupManifest = buildCupDiscoveryManifest({
    leagues,
    catalog,
    startSeason: config.season,
    endSeason: config.season,
    selectedInternalNames: config.cups,
    retrievedAt,
  });
  await writeManifest(repoPath(config.cupManifest), cupManifest);
  console.log(
    JSON.stringify(
      {
        leagueManifest: config.leagueManifest,
        cupManifest: config.cupManifest,
        retrievedAt,
      },
      null,
      2,
    ),
  );
  return 0;
}

async function execute(
  config: CurrentSeasonConfig,
  plan: CurrentSeasonPlan,
  leagueManifest: SeasonDiscoveryManifest | null,
  cupManifest: SeasonDiscoveryManifest | null,
): Promise<number> {
  const apiKey = process.env.FOOTYSTATS_API_KEY?.trim();
  if (!apiKey) {
    console.error("FOOTYSTATS_API_KEY is not set. Refusing to sync the current season.");
    return 2;
  }
  const available = plan.competitions.filter((item) => item.availability === "AVAILABLE" && item.providerName);
  if (available.length === 0) {
    console.log(JSON.stringify(plan, null, 2));
    console.error("No current-season competition is AVAILABLE. Nothing was requested.");
    return 1;
  }
  const client = new FootyStatsClient({
    apiKey,
    baseUrl: process.env.FOOTYSTATS_BASE_URL,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    minIntervalMs: config.minIntervalMs,
    maxConcurrency: config.maxConcurrency,
    logger: jsonLogger,
  });
  const prisma = createPrismaClient();
  const abort = new AbortController();
  const onInterrupt = (): void => {
    abort.abort();
  };
  process.on("SIGINT", onInterrupt);
  try {
    const reports = [];
    const leagueNames = available.filter((item) => item.kind === "LEAGUE").map((item) => item.providerName!);
    if (leagueNames.length > 0 && leagueManifest) {
      reports.push(
        await runHistoricalBackfill(prisma, {
          config: leagueImportConfig(config),
          manifest: leagueManifest,
          execute: true,
          source: client,
          competitionNames: leagueNames,
          seasonNames: [config.season],
          refreshCompleted: config.refreshCompleted,
          signal: abort.signal,
          logger: jsonLogger,
        }),
      );
    }
    const cupNames = available.filter((item) => item.kind === "CUP").map((item) => item.providerName!);
    if (cupNames.length > 0 && cupManifest && !abort.signal.aborted) {
      const matched = cupManifest.competitions.filter(
        (competition) => cupNames.includes(competition.name) && competition.country && competition.competitionExternalId,
      );
      if (matched.length > 0) {
        const cupImport = historicalConfigForCups(
          {
            ...parseCupImportConfig(await readJsonFile(repoPath("config/cup-import.json"))),
            startSeason: config.season,
            endSeason: config.season,
            includeMatchStatistics: config.includeMatchStatistics,
            includeTeamStatistics: config.includeTeamStatistics,
            includePlayerStatistics: false,
            includeOdds: false,
            dryRun: true,
            selectedCompetitions: config.cups,
            batchSize: config.batchSize,
            maxConcurrency: config.maxConcurrency,
            minIntervalMs: config.minIntervalMs,
            timeoutMs: config.timeoutMs,
            maxRetries: config.maxRetries,
          },
          matched.map((competition) => ({ name: competition.name, country: competition.country! })),
        );
        reports.push(
          await runHistoricalBackfill(prisma, {
            config: cupImport,
            manifest: { ...cupManifest, competitions: matched },
            execute: true,
            source: client,
            competitionNames: matched.map((competition) => competition.name),
            seasonNames: [config.season],
            refreshCompleted: config.refreshCompleted,
            signal: abort.signal,
            logger: jsonLogger,
          }),
        );
      }
    }
    const playerIngestion = await maybeSyncPlayers(prisma, client, config);
    console.log(JSON.stringify({ plan, reports, playerIngestion }, null, 2));
    const failed = reports.some(
      (report) => report.stoppedReason || report.results.some((result) => result.status === "FAILED" || result.status === "PARTIAL"),
    );
    return failed ? 1 : 0;
  } finally {
    process.off("SIGINT", onInterrupt);
    await prisma.$disconnect();
  }
}

async function maybeSyncPlayers(
  prisma: ReturnType<typeof createPrismaClient>,
  client: FootyStatsClient,
  config: CurrentSeasonConfig,
): Promise<{ enabled: boolean; providerRequests: number; reason: string }> {
  const playerConfig = await readPlayerIngestionConfig(repoPath("config/player-ingestion.json"));
  const permitted = playerSyncPermitted({
    currentSeasonEnabled: config.playerIngestion.enabled,
    playerConfigEnabled: playerConfig.enabled,
    execute: true,
    fromDaily: true,
  });
  if (!permitted) {
    return {
      enabled: false,
      providerRequests: 0,
      reason: "playerIngestion.enabled is false. The match sync did not call league-players.",
    };
  }
  const scoped = {
    ...playerConfig,
    seasons: [config.season],
    competitions: config.leagues.slice(0, playerConfig.maxCompetitions),
  };
  const plan = buildPlayerPlan({
    config: scoped,
    leagueManifest: await readManifestFile(repoPath(scoped.leagueManifest)),
    currentManifest: await readManifestFile(repoPath(scoped.currentManifest)),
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
  return {
    enabled: true,
    providerRequests: result.providerRequests,
    reason: "Current-season player refresh ran because both player ingestion flags were true.",
  };
}

function leagueImportConfig(config: CurrentSeasonConfig): HistoricalImportConfig {
  return parseHistoricalImportConfig({
    provider: "footystats",
    competitions: config.leagues,
    startSeason: config.season,
    endSeason: config.season,
    includeMatchStatistics: config.includeMatchStatistics,
    includeTeamStatistics: config.includeTeamStatistics,
    includePlayerStatistics: false,
    includeOdds: config.includeOdds,
    dryRun: true,
    batchSize: config.batchSize,
    maxConcurrency: config.maxConcurrency,
    minIntervalMs: config.minIntervalMs,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
  });
}

async function readOptionalManifest(filePath: string): Promise<SeasonDiscoveryManifest | CupDiscoveryManifest | null> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || !("competitions" in parsed)) {
      return null;
    }
    return parsed as SeasonDiscoveryManifest;
  } catch {
    return null;
  }
}

async function writeManifest(filePath: string, manifest: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(manifest, null, 2)}\n`);
}
