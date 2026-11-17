import { createPrismaClient } from "@football-analytics/database";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNoProviderCall, buildStrategyReport } from "../ingestion/players/strategy/build.js";
import { PLANNING_AS_OF } from "../ingestion/players/strategy/constants.js";
import { formatAcquisition, formatCatalog, formatCoverage, formatPilot, formatProspective, formatProvenance, formatValidation } from "../ingestion/players/strategy/format.js";
import type { StrategyFixture } from "../ingestion/players/strategy/fixtures.js";
import { countGuardedTables, loadStrategyInputs, readResearchPlayers, sameCounts } from "../ingestion/players/strategy/load.js";
import { loadRepoEnv } from "./historical-commands.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const code = await main(process.argv.slice(2));
process.exitCode = code;

async function main(argv: string[]): Promise<number> {
  const args = argv.filter((arg) => arg !== "--");
  if (args.some((arg) => arg === "--execute" || arg === "--authorize-historical" || arg === "--authorize-prospective")) {
    console.error("This command has no execute mode and does not call FootyStats.");
    return 2;
  }
  let outputDirectory = path.join(repoRoot, "services/ml/artifacts/player_data/strategy");
  let researchDirectory = path.join(repoRoot, "services/ml/artifacts/player_data/research");
  let fixturesPath: string | null = null;
  let asOf = PLANNING_AS_OF;
  let cutoffHours = 24;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--output" || arg === "--research" || arg === "--fixtures" || arg === "--as-of" || arg === "--cutoff-hours") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error(`${arg ?? ""} requires a value. No provider request was sent.`);
        return 2;
      }
      if (arg === "--output") {
        outputDirectory = path.resolve(value);
      } else if (arg === "--research") {
        researchDirectory = path.resolve(value);
      } else if (arg === "--fixtures") {
        fixturesPath = path.resolve(value);
      } else if (arg === "--as-of") {
        asOf = value;
      } else {
        cutoffHours = Number(value);
        if (!Number.isFinite(cutoffHours) || cutoffHours <= 0) {
          console.error("--cutoff-hours must be a positive number. No provider request was sent.");
          return 2;
        }
      }
      index += 1;
      continue;
    }
    console.error(`Unknown argument ${arg ?? ""}. No provider request was sent.`);
    return 2;
  }
  if (Number.isNaN(Date.parse(asOf))) {
    console.error("--as-of must be an instant. No provider request was sent.");
    return 2;
  }
  loadRepoEnv();
  const config = await readConfig();
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!fixturesPath && !databaseUrl) {
    console.error("DATABASE_URL is not set. Pass --fixtures to run from a local file. No provider request was sent.");
    return 2;
  }
  const prisma = fixturesPath || !databaseUrl ? null : createPrismaClient(databaseUrl);
  try {
    const before = prisma ? await countGuardedTables(prisma) : null;
    const loaded = prisma ? await loadStrategyInputs(prisma, researchDirectory) : null;
    const fixtures = fixturesPath ? await readFixtures(fixturesPath) : loaded?.fixtures ?? [];
    if (fixtures.length === 0) {
      console.error("No stored fixtures were loaded. A 38-matchday grid was not invented. No provider request was sent.");
      return 1;
    }
    const after = prisma ? await countGuardedTables(prisma) : null;
    const unchanged = before && after ? sameCounts(before, after) : null;
    if (unchanged === false) {
      console.error("Guarded table counts changed while this command was reading. No strategy report was written.");
      return 1;
    }
    const report = buildStrategyReport({
      fixtures,
      research: loaded?.research ?? (await readResearchPlayers(researchDirectory)),
      observedPagesByCompetition: loaded?.observedPagesByCompetition ?? new Map(),
      localEvidence: loaded?.localEvidence ?? {
        currentPlayerSeasonRows: null,
        premierLeague2022PlayerMatchRows: null,
        premierLeague2022DatedMemberships: null,
      },
      config,
      tableCountsUnchanged: unchanged,
      cutoffHours,
      asOf,
    });
    assertNoProviderCall(report);
    await writeReport(outputDirectory, report, before, after);
    console.log(
      JSON.stringify(
        {
          providerRequests: report.providerRequests,
          httpRequests: report.httpRequests,
          productionTablesMutated: report.productionTablesMutated,
          predictionsModified: report.predictionsModified,
          modelsTrained: report.modelsTrained,
          recommendedHistoricalStrategy: report.recommendedHistoricalStrategy.id,
          recommendedPilot: report.recommendedPilot.id,
          recommendedProspectiveStrategy: report.recommendedProspectiveStrategy.id,
          outputDirectory,
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    await prisma?.$disconnect();
  }
}

async function readConfig(): Promise<{
  currentSeasonPlayerIngestionEnabled: boolean;
  playerIngestionConfigEnabled: boolean;
  historicalSnapshots: boolean;
}> {
  const current = JSON.parse(await readFile(path.join(repoRoot, "config/current-season.json"), "utf8")) as {
    playerIngestion?: { enabled?: boolean };
  };
  const players = JSON.parse(await readFile(path.join(repoRoot, "config/player-ingestion.json"), "utf8")) as {
    enabled?: boolean;
    historicalSnapshots?: boolean;
  };
  return {
    currentSeasonPlayerIngestionEnabled: current.playerIngestion?.enabled === true,
    playerIngestionConfigEnabled: players.enabled === true,
    historicalSnapshots: players.historicalSnapshots === true,
  };
}

async function readFixtures(filePath: string): Promise<StrategyFixture[]> {
  const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("--fixtures must be a JSON array. No provider request was sent.");
  }
  return parsed as StrategyFixture[];
}

async function writeReport(
  outputDirectory: string,
  report: Awaited<ReturnType<typeof buildStrategyReport>>,
  before: Record<string, number> | null,
  after: Record<string, number> | null,
): Promise<void> {
  await mkdir(outputDirectory, { recursive: true });
  const sections: Record<string, { body: unknown; markdown: string }> = {
    "independent-validation": { body: report.validationPilot, markdown: formatValidation(report) },
    "acquisition-comparison": {
      body: {
        recommended: report.recommendedHistoricalStrategy,
        leagueCalendar: report.leagueCalendar,
        strategies: report.historicalStrategies.map((strategy) => ({
          id: strategy.id,
          description: strategy.description,
          estimate: strategy.estimate,
          simulatedFinished: strategy.simulated.finished,
          postponed: strategy.simulated.postponed,
        })),
      },
      markdown: formatAcquisition(report),
    },
    "match-coverage": {
      body: {
        predictionCutoffRule: report.predictionCutoffRule,
        playerStatisticsFabricated: report.playerStatisticsFabricated,
        actualStoredCoverage: report.actualStoredCoverage,
        independentlyVerifiedCoverage: report.independentlyVerifiedCoverage,
        simulated: report.historicalStrategies.map((strategy) => ({
          id: strategy.id,
          simulated: strategy.simulated,
        })),
      },
      markdown: formatCoverage(report),
    },
    "minimum-viable-dataset": {
      body: { recommended: report.recommendedPilot, scopes: report.pilotScopes },
      markdown: formatPilot(report),
    },
    "prospective-collection": {
      body: {
        planningAsOf: report.planningAsOf,
        recommended: report.recommendedProspectiveStrategy,
        pageCeilings: report.prospectivePageCeilings,
        plans: report.prospective,
        executionPlan: report.prospectiveExecutionPlan,
        config: report.config,
      },
      markdown: formatProspective(report),
    },
    "prospective-provenance": { body: report.provenancePolicy, markdown: formatProvenance(report) },
    "feature-catalog": { body: report.featureCatalog, markdown: formatCatalog(report) },
  };
  for (const [name, section] of Object.entries(sections)) {
    await writeFile(path.join(outputDirectory, `${name}.json`), `${JSON.stringify(section.body, null, 2)}\n`);
    await writeFile(path.join(outputDirectory, `${name}.md`), section.markdown);
  }
  await writeFile(
    path.join(outputDirectory, "manifest.json"),
    `${JSON.stringify(
      {
        phase: report.phase,
        providerRequests: report.providerRequests,
        httpRequests: report.httpRequests,
        productionTablesMutated: report.productionTablesMutated,
        predictionsModified: report.predictionsModified,
        modelsTrained: report.modelsTrained,
        playerIngestionActivated: report.playerIngestionActivated,
        historicalSnapshotsEnabled: report.historicalSnapshotsEnabled,
        playerStatisticsFabricated: report.playerStatisticsFabricated,
        tableCountsBefore: before,
        tableCountsAfter: after,
        tableCountsUnchanged: report.tableCountsUnchanged,
        localEvidence: report.localEvidence,
        recommendedHistoricalStrategy: report.recommendedHistoricalStrategy,
        recommendedPilot: report.recommendedPilot,
        recommendedProspectiveStrategy: report.recommendedProspectiveStrategy,
      },
      null,
      2,
    )}\n`,
  );
}
