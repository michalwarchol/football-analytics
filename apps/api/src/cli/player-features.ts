import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createPrismaClient } from "@football-analytics/database";
import { countGuardedTables, sameCounts } from "../ingestion/players/strategy/load.js";
import { DEFAULT_CUTOFF_HOURS, DEFAULT_DEPTH_MINUTES } from "../ingestion/players/features/constants.js";
import { loadFeatureInputs } from "../ingestion/players/features/load.js";
import { publishPlayerFeatures } from "../ingestion/players/features/publish.js";
import { loadRepoEnv } from "./historical-commands.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const code = await main(process.argv.slice(2));
process.exitCode = code;

async function main(argv: string[]): Promise<number> {
  const args = argv.filter((arg) => arg !== "--");
  if (args.some((arg) => arg === "--execute" || arg === "--authorize-historical" || arg === "--authorize-training")) {
    console.error("This command has no execute mode, does not call FootyStats, and does not train a model.");
    return 2;
  }
  let outputDirectory = path.join(repoRoot, "services/ml/artifacts/player_data/features");
  let researchDirectory = path.join(repoRoot, "services/ml/artifacts/player_data/research");
  let teamFeatures = path.join(repoRoot, "services/ml/data/processed/cross-competition/variant_c_full_context.parquet");
  let cutoffHours = DEFAULT_CUTOFF_HOURS;
  let depthMinutes = DEFAULT_DEPTH_MINUTES;
  let skipPython = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--skip-python") {
      skipPython = true;
      continue;
    }
    if (arg === "--output" || arg === "--research" || arg === "--team-features" || arg === "--cutoff-hours" || arg === "--depth-minutes") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error(`${arg ?? ""} requires a value. No provider request was sent.`);
        return 2;
      }
      if (arg === "--output") {
        outputDirectory = path.resolve(value);
      } else if (arg === "--research") {
        researchDirectory = path.resolve(value);
      } else if (arg === "--team-features") {
        teamFeatures = path.resolve(value);
      } else if (arg === "--cutoff-hours") {
        cutoffHours = Number(value);
      } else {
        depthMinutes = Number(value);
      }
      index += 1;
      continue;
    }
    console.error(`Unknown argument ${arg ?? ""}. No provider request was sent.`);
    return 2;
  }
  if (!Number.isFinite(cutoffHours) || cutoffHours <= 0 || !Number.isFinite(depthMinutes) || depthMinutes < 0) {
    console.error("Cutoff hours and depth minutes must be valid. No provider request was sent.");
    return 2;
  }
  loadRepoEnv();
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. No provider request was sent.");
    return 2;
  }
  const prisma = createPrismaClient(databaseUrl);
  try {
    const before = await countGuardedTables(prisma);
    const loaded = await loadFeatureInputs(prisma, researchDirectory);
    const after = await countGuardedTables(prisma);
    if (!sameCounts(before, after)) {
      console.error("Guarded table counts changed while this command was reading. No feature file was written.");
      return 1;
    }
    if (loaded.snapshots.length === 0 || loaded.fixtures.length === 0) {
      console.error("Research snapshots or fixtures were missing. Features were not invented.");
      return 1;
    }
    const published = await publishPlayerFeatures({
      loaded,
      outputDirectory,
      cutoffHours,
      depthMinutes,
      generatedAt: new Date().toISOString(),
    });
    if (!skipPython) {
      await execFileAsync(
        "uv",
        ["run", "--directory", path.join(repoRoot, "services/ml"), "python", "-m", "football_analytics_ml.cli.player_features", "--input", outputDirectory, "--team-features", teamFeatures],
        { cwd: repoRoot },
      );
    }
    const manifest = JSON.parse(await readFile(path.join(outputDirectory, "feature-manifest.json"), "utf8")) as { providerRequests?: number; modelsTrained?: boolean };
    if (manifest.providerRequests !== 0 || manifest.modelsTrained !== false) {
      console.error("The feature manifest recorded a provider call or a trained model.");
      return 1;
    }
    console.log(
      JSON.stringify({
        outputDirectory,
        matches: published.matrix.finishedFixtures,
        contentChecksum: published.manifest.content.checksum,
        strictVerified: published.matrix.coverage.thresholds.find((threshold) => threshold.thresholdDays === null)?.strictVerified ?? null,
        exploratoryUnlimited: published.matrix.coverage.thresholds.find((threshold) => threshold.thresholdDays === null)?.exploratoryFeaturesOnly ?? null,
        providerRequests: 0,
        modelsTrained: false,
      }),
    );
    return 0;
  } finally {
    await prisma.$disconnect();
  }
}
