import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../normalize.js";
import { buildValidationPilot } from "../strategy/validation-pilot.js";
import { buildPlayerFeatureCatalog } from "./catalog.js";
import { FEATURE_BUILDER_VERSION, FEATURE_PHASE, FEATURE_SCHEMA_VERSION } from "./constants.js";
import { formatCoverage, formatQuality } from "./format.js";
import type { LoadedFeatureInputs } from "./load.js";
import { buildFeatureMatrix, flattenFeatureRow, type FeatureMatrixResult } from "./matrix.js";
import { buildAcquisitionReadiness } from "./readiness.js";
import { buildValidationGate } from "./validation-gate.js";

export async function publishPlayerFeatures(input: {
  loaded: LoadedFeatureInputs;
  outputDirectory: string;
  cutoffHours: number;
  depthMinutes: number;
  generatedAt: string;
}): Promise<{ manifest: FeatureManifest; matrix: FeatureMatrixResult }> {
  const matrix = buildFeatureMatrix({
    fixtures: input.loaded.fixtures,
    snapshots: input.loaded.snapshots,
    mappings: input.loaded.mappings,
    seasonTeamIds: input.loaded.seasonTeamIds,
    datasetVersion: input.loaded.datasetVersion,
    researchContentChecksum: input.loaded.researchContentChecksum,
    cutoffHours: input.cutoffHours,
    depthMinutes: input.depthMinutes,
  });
  const catalog = buildPlayerFeatureCatalog(input.depthMinutes);
  const pilot = input.loaded.pilotPlayers
    ? buildValidationPilot({
        earlier: input.loaded.pilotPlayers.earlier,
        later: input.loaded.pilotPlayers.later,
        earlierCutoff: input.loaded.pilotPlayers.earlierCutoff,
        laterCutoff: input.loaded.pilotPlayers.laterCutoff,
        localPlayerMatchRows: null,
        localDatedMemberships: null,
      })
    : null;
  const verifiedReferenceValues = pilot ? pilot.rows.filter((row) => row.validationStatus !== "UNVERIFIED").length : 0;
  const gate = buildValidationGate({ selectedPlayers: pilot?.sampleSize ?? null, verifiedReferenceValues });
  const readiness = buildAcquisitionReadiness(matrix.coverage);
  const exploratory = matrix.exploratory.map(flattenFeatureRow);
  const strict = matrix.strict.map(flattenFeatureRow);
  const contentChecksum = sha256({
    schemaVersion: FEATURE_SCHEMA_VERSION,
    depthMinutes: input.depthMinutes,
    cutoffHours: input.cutoffHours,
    exploratory,
    strict,
  });
  const manifest: FeatureManifest = {
    phase: FEATURE_PHASE,
    schemaVersion: FEATURE_SCHEMA_VERSION,
    builderVersion: FEATURE_BUILDER_VERSION,
    generatedAt: input.generatedAt,
    content: { algorithm: "sha256", checksum: contentChecksum, excludes: ["generatedAt"] },
    sourceDatasetVersion: input.loaded.datasetVersion,
    researchContentChecksum: input.loaded.researchContentChecksum,
    providerRequests: 0,
    httpRequests: 0,
    modelsTrained: false,
    predictionsModified: false,
    productionFeaturesModified: false,
    trainingAuthorized: false,
    productionEligible: false,
    matchOutcomesIncluded: false,
    pageOneChecksumSkipsLaterPages: false,
    files: [
      "feature-catalog.json",
      "features-exploratory.json",
      "features-strict.json",
      "features-exploratory.parquet",
      "features-strict.parquet",
      "feature-quality.json",
      "feature-quality.md",
      "feature-coverage.json",
      "feature-coverage.md",
      "feature-correlations.json",
      "feature-manifest.json",
      "partial-squad-aggregates.json",
    ],
  };
  const quality = {
    ...matrix.quality,
    normalizedDepth: matrix.normalizedDepth,
    identity: matrix.identity,
    lastMatchAt: matrix.lastMatchAt,
    validationGate: gate,
    acquisitionReadiness: readiness,
    predictivePerformanceClaimed: false,
  };
  await mkdir(input.outputDirectory, { recursive: true });
  await writeJson(input.outputDirectory, "feature-catalog.json", catalog);
  await writeJson(input.outputDirectory, "features-exploratory.json", exploratory);
  await writeJson(input.outputDirectory, "features-strict.json", strict);
  await writeJson(input.outputDirectory, "feature-quality.json", quality);
  await writeFile(path.join(input.outputDirectory, "feature-quality.md"), formatQuality(matrix.quality, matrix, gate, readiness), "utf8");
  await writeJson(input.outputDirectory, "feature-coverage.json", matrix.coverage);
  await writeFile(path.join(input.outputDirectory, "feature-coverage.md"), formatCoverage(matrix.coverage), "utf8");
  await writeJson(input.outputDirectory, "partial-squad-aggregates.json", matrix.partialSquadAggregates);
  await writeJson(input.outputDirectory, "feature-correlations.json", {
    status: "PENDING_PYTHON_EXPORT",
    predictivePerformanceClaimed: false,
    featureSelectionTunedOnHoldout: false,
    note: "The Python exporter replaces this file with descriptive correlations. It does not train a model.",
  });
  await writeJson(input.outputDirectory, "feature-manifest.json", manifest);
  return { manifest, matrix };
}

export interface FeatureManifest {
  phase: typeof FEATURE_PHASE;
  schemaVersion: typeof FEATURE_SCHEMA_VERSION;
  builderVersion: typeof FEATURE_BUILDER_VERSION;
  generatedAt: string;
  content: { algorithm: "sha256"; checksum: string; excludes: string[] };
  sourceDatasetVersion: string;
  researchContentChecksum: string;
  providerRequests: 0;
  httpRequests: 0;
  modelsTrained: false;
  predictionsModified: false;
  productionFeaturesModified: false;
  trainingAuthorized: false;
  productionEligible: false;
  matchOutcomesIncluded: false;
  pageOneChecksumSkipsLaterPages: false;
  files: string[];
}

async function writeJson(directory: string, name: string, value: unknown): Promise<void> {
  await writeFile(path.join(directory, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
