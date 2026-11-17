import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadExperimentInventory } from "../max-time-experiment/inventory.js";
import { sha256 } from "../normalize.js";
import { teamAggregationDesign } from "./aggregation.js";
import { assignValidationStatus, validateSeason } from "./chronology.js";
import { ingestionCostComparison } from "./cost.js";
import { assessFeatureEligibility } from "./eligibility.js";
import { formatAggregation, formatCost, formatEligibility, formatFieldReport, formatValidation } from "./format.js";
import { fieldCompleteness } from "./quality.js";
import { assembleSeasonSnapshots, cutoffFileName, seasonOutputDirectory } from "./project.js";
import {
  RESEARCH_BUILDER_VERSION,
  RESEARCH_DATASET_VERSION,
  RESEARCH_LIMITATIONS,
  type CurrentObservationCatalog,
  type ResearchManifest,
  type ResearchSnapshotFile,
  type SeasonValidationReport,
} from "./schema.js";
import { defaultResearchSources, readCurrentObservationCatalog, toRepoRelative, type ResearchSource } from "./sources.js";
import type { ValidationStatus } from "../max-time-experiment/types.js";

export class ResearchDatasetWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResearchDatasetWriteError";
  }
}

export interface BuildPlayerResearchDatasetInput {
  repoRoot: string;
  outputDirectory: string;
  sources?: ResearchSource[];
  includePartial?: boolean;
  replace?: boolean;
  generatedAt?: string;
}

export interface BuildPlayerResearchDatasetResult {
  status: "written" | "unchanged";
  outputDirectory: string;
  contentChecksum: string;
  validationStatus: ValidationStatus;
  providerRequests: 0;
  httpRequests: 0;
  productionTablesMutated: false;
  prospectivePredictionsModified: false;
  trainingDatasetsModified: false;
  trainingEligible: false;
  playerRecordCount: number;
  manifest: ResearchManifest;
  seasons: Array<{
    seasonName: string;
    providerSeasonId: string;
    validationStatus: ValidationStatus;
    playerRecordCount: number;
    cutoffs: Array<{ requestedCutoff: string; players: number; publishedPlayers: number; populationClaim: string; coverage: string }>;
    currentObservation: CurrentObservationCatalog;
    clubIdentifierChanges: number;
    verifiedTransfers: 0;
  }>;
}

interface SeasonBuild {
  source: ResearchSource;
  validation: SeasonValidationReport;
  currentObservation: CurrentObservationCatalog;
  quality: ReturnType<typeof fieldCompleteness>[];
  snapshots: ResearchSnapshotFile[];
  withheld: Array<{ requestedCutoff: string; coverage: string; populationClaim: string; parsedPlayers: number }>;
  sources: Array<{ sourceFile: string; checksum: string; checksumValid: boolean }>;
}

export async function buildPlayerResearchDataset(input: BuildPlayerResearchDatasetInput): Promise<BuildPlayerResearchDatasetResult> {
  const sources = input.sources ?? defaultResearchSources(input.repoRoot);
  const includePartial = input.includePartial ?? false;
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  const seasons: SeasonBuild[] = [];
  for (const source of sources) {
    seasons.push(await buildSeason(input.repoRoot, source, includePartial));
  }
  const eligibility = assessFeatureEligibility({
    snapshots: seasons.flatMap((season) => season.snapshots),
    validations: seasons.map((season) => season.validation),
  });
  const aggregation = teamAggregationDesign();
  const cost = ingestionCostComparison();
  const reproducible = {
    datasetVersion: RESEARCH_DATASET_VERSION,
    builderVersion: RESEARCH_BUILDER_VERSION,
    seasons: seasons.map(reproducibleSeason),
    eligibility,
    aggregation,
    cost,
    limitations: RESEARCH_LIMITATIONS,
  };
  const contentChecksum = sha256(reproducible);
  const manifest = rootManifest(seasons, contentChecksum, generatedAt);
  const status = await writeDataset({
    outputDirectory: input.outputDirectory,
    replace: input.replace ?? false,
    manifest,
    seasons,
    eligibility,
    aggregation,
    cost,
  });
  return {
    status,
    outputDirectory: input.outputDirectory,
    contentChecksum,
    validationStatus: manifest.validationStatus,
    providerRequests: 0,
    httpRequests: 0,
    productionTablesMutated: false,
    prospectivePredictionsModified: false,
    trainingDatasetsModified: false,
    trainingEligible: false,
    playerRecordCount: manifest.seasons.reduce((sum, season) => sum + season.playerRecordCount, 0),
    manifest: status === "unchanged" ? await readManifest(path.join(input.outputDirectory, "manifest.json")) : manifest,
    seasons: seasons.map((season) => ({
      seasonName: season.source.seasonName,
      providerSeasonId: season.source.providerSeasonId,
      validationStatus: season.validation.status,
      playerRecordCount: season.snapshots.reduce((sum, snapshot) => sum + snapshot.records.length, 0),
      cutoffs: [
        ...season.snapshots.map((snapshot) => ({
          requestedCutoff: snapshot.requestedCutoff,
          players: snapshot.records.length,
          publishedPlayers: snapshot.records.length,
          populationClaim: snapshot.populationClaim,
          coverage: snapshot.coverage,
        })),
        ...season.withheld.map((snapshot) => ({
          requestedCutoff: snapshot.requestedCutoff,
          players: snapshot.parsedPlayers,
          publishedPlayers: 0,
          populationClaim: snapshot.populationClaim,
          coverage: snapshot.coverage,
        })),
      ],
      currentObservation: season.currentObservation,
      clubIdentifierChanges: season.validation.clubIdentifierChanges.length,
      verifiedTransfers: 0 as const,
    })),
  };
}

async function buildSeason(repoRoot: string, source: ResearchSource, includePartial: boolean): Promise<SeasonBuild> {
  const inventory = await loadExperimentInventory(source.directory, { cutoffA: source.cutoffA, cutoffB: source.cutoffB });
  const assembled = await assembleSeasonSnapshots({ source, repoRoot, inventory, includePartial });
  const validation = validateSeason({ source, inventory, snapshots: assembled });
  assignValidationStatus(assembled, validation.status);
  const quality = assembled.map((snapshot) =>
    fieldCompleteness(
      snapshot,
      {
        competitionKey: source.competitionKey,
        competitionName: source.competitionName,
        seasonName: source.seasonName,
        providerSeasonId: source.providerSeasonId,
      },
      new Set(validation.cumulativeDecreasePlayerIds),
    ),
  );
  const currentObservation = await readCurrentObservationCatalog({
    reportPath: source.currentObservationReport,
    repoRoot,
    expectedCollectionDate: source.expectedCollectionDate,
  });
  return {
    source,
    validation,
    currentObservation,
    quality,
    snapshots: assembled.filter((snapshot) => snapshot.includedInResearchDataset).map((snapshot) => toSnapshotFile(source, snapshot, validation.status)),
    withheld: assembled
      .filter((snapshot) => !snapshot.includedInResearchDataset)
      .map((snapshot) => ({
        requestedCutoff: snapshot.requestedCutoff,
        coverage: snapshot.coverage,
        populationClaim: snapshot.populationClaim,
        parsedPlayers: snapshot.parsedRecords.length,
      })),
    sources: inventory.files.map((file) => ({
      sourceFile: toRepoRelative(repoRoot, path.join(source.directory, file.fileName)),
      checksum: file.checksum ?? "",
      checksumValid: file.checksumValid,
    })),
  };
}

function toSnapshotFile(
  source: ResearchSource,
  snapshot: Awaited<ReturnType<typeof assembleSeasonSnapshots>>[number],
  status: ValidationStatus,
): ResearchSnapshotFile {
  return {
    datasetVersion: RESEARCH_DATASET_VERSION,
    builderVersion: RESEARCH_BUILDER_VERSION,
    competitionKey: source.competitionKey,
    competitionName: source.competitionName,
    seasonName: source.seasonName,
    providerSeasonId: source.providerSeasonId,
    label: snapshot.label,
    requestedCutoff: snapshot.requestedCutoff,
    maxTimeParameter: snapshot.maxTimeParameter,
    fetchedAt: snapshot.fetchedAt,
    firstObservedAt: null,
    publishedAt: null,
    snapshotProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    provenancePromoted: false,
    historicalValidationStatus: status,
    coverage: snapshot.coverage,
    populationClaim: snapshot.populationClaim,
    trainingEligible: false,
    productionEligible: false,
    providerRequestDuringBuild: false,
    sourcePages: snapshot.sourcePages,
    records: snapshot.records,
  };
}

function reproducibleSeason(season: SeasonBuild) {
  return {
    competitionKey: season.source.competitionKey,
    seasonName: season.source.seasonName,
    providerSeasonId: season.source.providerSeasonId,
    sources: season.sources,
    snapshots: season.snapshots.map((snapshot) => ({
      requestedCutoff: snapshot.requestedCutoff,
      maxTimeParameter: snapshot.maxTimeParameter,
      coverage: snapshot.coverage,
      populationClaim: snapshot.populationClaim,
      sourcePages: snapshot.sourcePages,
      records: snapshot.records,
    })),
    withheld: season.withheld,
    quality: season.quality,
    validation: season.validation,
    currentObservation: season.currentObservation,
  };
}

function rootManifest(seasons: SeasonBuild[], checksum: string, generatedAt: string): ResearchManifest {
  const statuses = seasons.map((season) => season.validation.status);
  return {
    datasetVersion: RESEARCH_DATASET_VERSION,
    builderVersion: RESEARCH_BUILDER_VERSION,
    generation: {
      generatedAt,
      providerRequests: 0,
      httpRequests: 0,
      productionTablesMutated: false,
      prospectivePredictionsModified: false,
      trainingDatasetsModified: false,
      trainingEligible: false,
      activeModelsModified: false,
    },
    content: {
      algorithm: "sha256",
      checksum,
      excludes: ["generation.generatedAt"],
    },
    competitions: [...new Set(seasons.map((season) => season.source.competitionKey))],
    seasons: seasons.map((season) => ({
      competitionKey: season.source.competitionKey,
      seasonName: season.source.seasonName,
      providerSeasonId: season.source.providerSeasonId,
      validationStatus: season.validation.status,
      cutoffs: season.snapshots.map((snapshot) => snapshot.requestedCutoff),
      playerRecordCount: season.snapshots.reduce((sum, snapshot) => sum + snapshot.records.length, 0),
      coverage: season.snapshots.map((snapshot) => ({
        requestedCutoff: snapshot.requestedCutoff,
        coverage: snapshot.coverage,
        populationClaim: snapshot.populationClaim,
        players: snapshot.records.length,
      })),
    })),
    sources: seasons.flatMap((season) => season.sources),
    validationStatus: rollup(statuses),
    knownLimitations: RESEARCH_LIMITATIONS,
    trainingEligible: false,
    productionEligible: false,
  };
}

function rollup(statuses: ValidationStatus[]): ValidationStatus {
  if (statuses.some((status) => status === "FAIL")) {
    return "FAIL";
  }
  if (statuses.some((status) => status === "PARTIAL" || status === "UNVERIFIED")) {
    return "PARTIAL";
  }
  if (statuses.length > 0 && statuses.every((status) => status === "PASS")) {
    return "PASS";
  }
  return "UNVERIFIED";
}

async function writeDataset(input: {
  outputDirectory: string;
  replace: boolean;
  manifest: ResearchManifest;
  seasons: SeasonBuild[];
  eligibility: ReturnType<typeof assessFeatureEligibility>;
  aggregation: ReturnType<typeof teamAggregationDesign>;
  cost: ReturnType<typeof ingestionCostComparison>;
}): Promise<"written" | "unchanged"> {
  const manifestPath = path.join(input.outputDirectory, "manifest.json");
  const existing = await readExistingManifest(manifestPath);
  if (existing && existing.content.checksum === input.manifest.content.checksum && !input.replace) {
    return "unchanged";
  }
  if (existing && existing.content.checksum !== input.manifest.content.checksum && !input.replace) {
    throw new ResearchDatasetWriteError(
      "A research dataset already exists and its content checksum differs. The existing files were left unchanged. Pass --replace to write a new version.",
    );
  }
  await mkdir(input.outputDirectory, { recursive: true });
  await writeJson(manifestPath, input.manifest);
  await mkdir(path.join(input.outputDirectory, "assessments"), { recursive: true });
  await writeJson(path.join(input.outputDirectory, "assessments/feature-readiness.json"), input.eligibility);
  await writeText(path.join(input.outputDirectory, "assessments/feature-readiness.md"), formatEligibility(input.eligibility));
  await writeJson(path.join(input.outputDirectory, "assessments/team-aggregation.json"), input.aggregation);
  await writeText(path.join(input.outputDirectory, "assessments/team-aggregation.md"), formatAggregation(input.aggregation.features));
  await writeJson(path.join(input.outputDirectory, "assessments/ingestion-cost.json"), input.cost);
  await writeText(path.join(input.outputDirectory, "assessments/ingestion-cost.md"), formatCost(input.cost));
  for (const season of input.seasons) {
    const directory = seasonOutputDirectory(input.outputDirectory, season.source);
    await mkdir(path.join(directory, "snapshots"), { recursive: true });
    await mkdir(path.join(directory, "reports"), { recursive: true });
    await writeJson(path.join(directory, "manifest.json"), seasonManifest(season));
    await writeJson(path.join(directory, "current-observation.json"), season.currentObservation);
    await writeJson(path.join(directory, "reports/field-completeness.json"), season.quality);
    await writeText(path.join(directory, "reports/field-completeness.md"), formatFieldReport(season.quality));
    await writeJson(path.join(directory, "reports/historical-validation.json"), season.validation);
    await writeText(path.join(directory, "reports/historical-validation.md"), formatValidation(season.validation));
    for (const snapshot of season.snapshots) {
      await writeJson(path.join(directory, "snapshots", cutoffFileName(snapshot.requestedCutoff)), snapshot);
    }
  }
  return "written";
}

function seasonManifest(season: SeasonBuild) {
  return {
    datasetVersion: RESEARCH_DATASET_VERSION,
    builderVersion: RESEARCH_BUILDER_VERSION,
    competitionKey: season.source.competitionKey,
    competitionName: season.source.competitionName,
    seasonName: season.source.seasonName,
    providerSeasonId: season.source.providerSeasonId,
    validationStatus: season.validation.status,
    trainingEligible: false as const,
    productionEligible: false as const,
    providerRequests: 0 as const,
    productionTablesMutated: false as const,
    playerRecordCount: season.snapshots.reduce((sum, snapshot) => sum + snapshot.records.length, 0),
    cutoffs: season.snapshots.map((snapshot) => ({
      requestedCutoff: snapshot.requestedCutoff,
      players: snapshot.records.length,
      coverage: snapshot.coverage,
      populationClaim: snapshot.populationClaim,
      provenance: snapshot.snapshotProvenance,
    })),
    withheldCutoffs: season.withheld,
    sources: season.sources,
    currentObservation: season.currentObservation,
    knownLimitations: RESEARCH_LIMITATIONS,
  };
}

async function readExistingManifest(filePath: string): Promise<ResearchManifest | null> {
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as ResearchManifest;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw new ResearchDatasetWriteError(`The existing research manifest could not be read, so it was not overwritten: ${filePath}`);
  }
}

async function readManifest(filePath: string): Promise<ResearchManifest> {
  const manifest = await readExistingManifest(filePath);
  if (!manifest) {
    throw new ResearchDatasetWriteError(`The research manifest is missing: ${filePath}`);
  }
  return manifest;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function writeText(filePath: string, value: string): Promise<void> {
  await writeFile(filePath, value.endsWith("\n") ? value : `${value}\n`, "utf8");
}
