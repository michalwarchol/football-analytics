import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPlayerResearchDataset, ResearchDatasetWriteError } from "../ingestion/players/research/build.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const code = await main(process.argv.slice(2));
process.exitCode = code;

async function main(argv: string[]): Promise<number> {
  const args = argv.filter((arg) => arg !== "--");
  if (args.includes("--execute") || args.includes("--authorize-historical")) {
    console.error("The research dataset builder does not accept --execute and does not call FootyStats.");
    return 2;
  }
  let replace = false;
  let includePartial = false;
  let outputDirectory = path.join(repoRoot, "services/ml/artifacts/player_data/research");
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--replace") {
      replace = true;
      continue;
    }
    if (arg === "--include-partial") {
      includePartial = true;
      continue;
    }
    if (arg === "--output") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) {
        console.error("--output requires a directory. No provider request was sent.");
        return 2;
      }
      outputDirectory = path.resolve(value);
      index += 1;
      continue;
    }
    console.error(`Unknown argument ${arg ?? ""}. No provider request was sent.`);
    return 2;
  }
  try {
    const result = await buildPlayerResearchDataset({
      repoRoot,
      outputDirectory,
      replace,
      includePartial,
    });
    console.log(
      JSON.stringify(
        {
          status: result.status,
          validationStatus: result.validationStatus,
          playerRecordCount: result.playerRecordCount,
          contentChecksum: result.contentChecksum,
          providerRequests: result.providerRequests,
          httpRequests: result.httpRequests,
          productionTablesMutated: result.productionTablesMutated,
          prospectivePredictionsModified: result.prospectivePredictionsModified,
          trainingEligible: result.trainingEligible,
          outputDirectory: result.outputDirectory,
          seasons: result.seasons.map((season) => ({
            seasonName: season.seasonName,
            providerSeasonId: season.providerSeasonId,
            validationStatus: season.validationStatus,
            playerRecordCount: season.playerRecordCount,
            cutoffs: season.cutoffs,
            clubIdentifierChanges: season.clubIdentifierChanges,
            verifiedTransfers: season.verifiedTransfers,
            currentObservation: {
              provenance: season.currentObservation.provenance,
              includedInResearchRecords: season.currentObservation.includedInResearchRecords,
              reportedPlayerCount: season.currentObservation.reportedPlayerCount,
              publishedAt: season.currentObservation.publishedAt,
            },
          })),
        },
        null,
        2,
      ),
    );
    return result.validationStatus === "FAIL" ? 1 : 0;
  } catch (error) {
    if (error instanceof ResearchDatasetWriteError) {
      console.error(error.message);
      return 2;
    }
    console.error(error instanceof Error ? error.message : "The research dataset build failed. No provider request was sent.");
    return 1;
  }
}
