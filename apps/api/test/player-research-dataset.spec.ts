import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { teamAggregationDesign } from "../src/ingestion/players/research/aggregation.js";
import { buildPlayerResearchDataset, ResearchDatasetWriteError } from "../src/ingestion/players/research/build.js";
import { associateSnapshotWithPredictionCutoff, ingestionCostComparison, INGESTION_ASSUMPTIONS } from "../src/ingestion/players/research/cost.js";
import { maxTimeQueryValue } from "../src/ingestion/players/max-time-experiment/format.js";
import { sha256 } from "../src/ingestion/players/normalize.js";
import type { ResearchSnapshotFile } from "../src/ingestion/players/research/schema.js";
import type { ResearchSource } from "../src/ingestion/players/research/sources.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CUTOFF_A = "2022-10-01T00:00:00.000Z";
const CUTOFF_B = "2023-03-01T00:00:00.000Z";
const FETCHED_AT = "2026-11-10T13:50:50.331Z";
const SEASON_ID = "7704";

describe("historical player research dataset", () => {
  it("reconstructs a complete snapshot from every stored page", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", page: 1, maxPage: 2, players: [row(1, { name: "First" })], total: 2 },
      { label: "A", page: 2, maxPage: 2, players: [row(2, { name: "Second" })], total: 2 },
      { label: "B", players: [row(1), row(2)] },
    ]);
    const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    expect(snapshot.populationClaim).toBe("COMPLETE");
    expect(snapshot.records.map((record) => record.providerPlayerId)).toEqual(["1", "2"]);
    expect(snapshot.records.find((record) => record.providerPlayerId === "2")?.lineage.sourcePage).toBe(2);
    expect(result.providerRequests).toBe(0);
    expect(snapshot.providerRequestDuringBuild).toBe(false);
  });

  it("withholds an incomplete page set unless diagnostic inclusion is explicit", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", page: 1, maxPage: 2, players: [row(1)], total: 2 },
      { label: "B", players: [row(1)] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    await expect(readSnapshot(fixture.output, CUTOFF_A)).rejects.toThrow();
    const quality = JSON.parse(await readFile(path.join(fixture.output, "premier-league/2022-2023/reports/field-completeness.json"), "utf8")) as Array<{ requestedCutoff: string; populationClaim: string; includedInResearchDataset: boolean }>;
    expect(quality.find((cutoff) => cutoff.requestedCutoff === CUTOFF_A)).toMatchObject({
      populationClaim: "WITHHELD_INCOMPLETE",
      includedInResearchDataset: false,
    });

    const diagnostic = await createFixture();
    await writePages(diagnostic.experiments, [
      { label: "A", page: 1, maxPage: 2, players: [row(1)], total: 2 },
      { label: "B", players: [row(1)] },
    ]);
    await buildPlayerResearchDataset({
      repoRoot: diagnostic.root,
      outputDirectory: diagnostic.output,
      sources: [diagnostic.source],
      includePartial: true,
    });
    const partial = await readSnapshot(diagnostic.output, CUTOFF_A);
    expect(partial.populationClaim).toBe("DIAGNOSTIC_PARTIAL");
    expect(partial.records).toHaveLength(1);
  });

  it("reports duplicate player identities and does not publish them as a complete population", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(5), row(5, { goals: 4 })], total: 2 },
      { label: "B", players: [row(5)] },
    ]);
    const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const validation = JSON.parse(await readFile(path.join(fixture.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      checks: Array<{ id: string; status: string; examples: string[] }>;
    };
    const duplicates = validation.checks.find((check) => check.id === "duplicate_player_ids");
    expect(duplicates?.status).toBe("FAIL");
    expect(duplicates?.examples.join(" ")).toContain("5");
    await expect(readSnapshot(fixture.output, CUTOFF_A)).rejects.toThrow();
    expect(result.trainingEligible).toBe(false);
  });

  it("preserves zero statistics and does not treat them as missing", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(7, { appearances: 0, goals: 0, minutes: 0, minutesHome: 0, minutesAway: 0 })] },
      { label: "B", players: [row(7, { appearances: 0, goals: 0, minutes: 0, minutesHome: 0, minutesAway: 0 })] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    expect(snapshot.records[0]?.statistics.appearances).toBe(0);
    expect(snapshot.records[0]?.statistics.goals).toBe(0);
    expect(snapshot.records[0]?.statistics.minutesPlayed).toBe(0);
    const quality = await readQuality(fixture.output, CUTOFF_A);
    expect(quality.fields.goals).toMatchObject({ nonNull: 1, nullCount: 0, zeroCount: 1 });
  });

  it("preserves null statistics instead of storing them as zero", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(8, { goals: null, assists: null })] },
      { label: "B", players: [row(8, { goals: null, assists: null })] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    expect(snapshot.records[0]?.statistics.goals).toBeNull();
    expect(snapshot.records[0]?.statistics.assists).toBeNull();
    expect(snapshot.records[0]?.statistics.appearances).toBe(1);
    const quality = await readQuality(fixture.output, CUTOFF_A);
    expect(quality.fields.goals).toMatchObject({ nonNull: 0, nullCount: 1, zeroCount: 0 });
  });

  it("keeps the requested cutoff, max_time parameter, and fetch time apart", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(9)] },
      { label: "B", players: [row(9)] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    const record = snapshot.records[0];
    expect(record?.requestedCutoff).toBe(CUTOFF_A);
    expect(record?.maxTimeParameter).toBe(maxTimeQueryValue(CUTOFF_A));
    expect(record?.maxTimeParameter).toBe("1664582400");
    expect(record?.fetchedAt).toBe(FETCHED_AT);
    expect(record?.fetchedAt).not.toBe(record?.requestedCutoff);
    expect(record?.firstObservedAt).toBeNull();
    expect(() => maxTimeQueryValue("1664582400000")).toThrow(/UTC instant/);
  });

  it("rejects a payload whose checksum does not match the file", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(10)], checksum: "a".repeat(64) },
      { label: "B", players: [row(10)] },
    ]);
    const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const validation = JSON.parse(await readFile(path.join(fixture.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      checks: Array<{ id: string; status: string }>;
    };
    expect(validation.checks.find((check) => check.id === "checksums")?.status).toBe("FAIL");
    expect(result.seasons[0]?.playerRecordCount).toBe(1);
    await expect(readSnapshot(fixture.output, CUTOFF_A)).rejects.toThrow();
  });

  it("stores reconstructed provenance and does not promote it", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(11)] },
      { label: "B", players: [row(11)] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    expect(snapshot.snapshotProvenance).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(snapshot.provenancePromoted).toBe(false);
    expect(snapshot.records.every((record) => record.snapshotProvenance === "RECONSTRUCTED_HISTORICAL_SNAPSHOT" && record.provenancePromoted === false)).toBe(true);
    const validation = JSON.parse(await readFile(path.join(fixture.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      provenancePromotion: { applied: boolean; storedProvenance: string };
      status: string;
    };
    expect(validation.provenancePromotion.applied).toBe(false);
    expect(validation.provenancePromotion.storedProvenance).toBe("RECONSTRUCTED_HISTORICAL_SNAPSHOT");
    expect(validation.status).toBe("PARTIAL");
  });

  it("leaves publication timestamps null when the provider did not supply one", async () => {
    const fixture = await createFixture();
    const withPublication = row(12);
    withPublication.published_at = "2022-09-01T00:00:00.000Z";
    await writePages(fixture.experiments, [
      { label: "A", players: [withPublication] },
      { label: "B", players: [row(12)] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    expect(snapshot.publishedAt).toBeNull();
    expect(snapshot.records[0]?.publishedAt).toBeNull();
    const validation = JSON.parse(await readFile(path.join(fixture.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      checks: Array<{ id: string; status: string; detail: string }>;
      publicationEvidence: string;
    };
    expect(validation.checks.find((check) => check.id === "published_before_cutoff")?.status).toBe("UNVERIFIED");
    expect(validation.publicationEvidence).toBe("UNVERIFIED");
  });

  it("represents provider club id 0 as unresolved membership and keeps the raw id", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(13, { club: 0, appearances: 0, lastMatch: 0 })] },
      { label: "B", players: [row(13, { club: 152 })] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const earlier = await readSnapshot(fixture.output, CUTOFF_A);
    const record = earlier.records[0];
    expect(record?.membership.rawClubTeamId).toBe("0");
    expect(record?.membership.normalizedClubTeamId).toBe("0");
    expect(record?.membership.classification).toBe("UNRESOLVED_MEMBERSHIP");
    expect(record?.membership.unresolvedReason).toBe("PROVIDER_CLUB_ID_ZERO");
    expect(record?.providerTeamId).toBeNull();
    expect(record?.membership.verifiedTransfer).toBe(false);
    expect(record?.membership.verifiedDatedMembership).toBe(false);
    const validation = JSON.parse(await readFile(path.join(fixture.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      verifiedTransfers: unknown[];
      clubIdentifierChanges: Array<{ classification: string; verifiedTransfer: boolean }>;
    };
    expect(validation.verifiedTransfers).toEqual([]);
    expect(validation.clubIdentifierChanges).toEqual([
      expect.objectContaining({ classification: "UNRESOLVED_CLUB_ID_LATER_OBSERVED", verifiedTransfer: false, earlierRawClubId: "0", laterRawClubId: "152" }),
    ]);
  });

  it("does not treat a missing club id as a transfer", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(14, { club: null })] },
      { label: "B", players: [row(14, { club: null })] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    expect(snapshot.records[0]?.membership.classification).toBe("UNRESOLVED_MEMBERSHIP");
    expect(snapshot.records[0]?.membership.unresolvedReason).toBe("MISSING_CLUB_ID");
    expect(snapshot.records[0]?.membership.rawClubTeamId).toBeNull();
    expect(snapshot.records[0]?.membership.suspectedClubChange).toBe(false);
    expect(snapshot.records[0]?.membership.verifiedTransfer).toBe(false);
    expect(snapshot.records[0]?.teamId).toBeNull();
    expect(snapshot.records[0]?.internalPlayerId).toBeNull();
  });

  it("records a cumulative decrease without relabeling it as a correction", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(15, { goals: 3, minutes: 180 })] },
      { label: "B", players: [row(15, { goals: 1, minutes: 180 })] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const validation = JSON.parse(await readFile(path.join(fixture.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      status: string;
      checks: Array<{ id: string; status: string; examples: string[] }>;
      cumulativeDecreasePlayerIds: string[];
    };
    expect(validation.checks.find((check) => check.id === "cumulative_decreases")).toMatchObject({ status: "FAIL" });
    expect(validation.cumulativeDecreasePlayerIds).toContain("15");
    expect(validation.status).toBe("FAIL");
    const snapshot = await readSnapshot(fixture.output, CUTOFF_B);
    expect(snapshot.records[0]?.statistics.goals).toBe(1);
    expect(snapshot.records[0]?.trainingEligible).toBe(false);
  });

  it("fails when lastMatchAt is after the requested cutoff and passes when it is earlier", async () => {
    const failing = await createFixture();
    await writePages(failing.experiments, [
      { label: "A", players: [row(16, { lastMatch: 1_664_582_401 })] },
      { label: "B", players: [row(16, { lastMatch: 1_664_582_401 })] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: failing.root, outputDirectory: failing.output, sources: [failing.source] });
    const failed = JSON.parse(await readFile(path.join(failing.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      checks: Array<{ id: string; status: string }>;
    };
    expect(failed.checks.find((check) => check.id === "last_match_after_cutoff")?.status).toBe("FAIL");

    const passing = await createFixture();
    await writePages(passing.experiments, [
      { label: "A", players: [row(16)] },
      { label: "B", players: [row(16)] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: passing.root, outputDirectory: passing.output, sources: [passing.source] });
    const passed = JSON.parse(await readFile(path.join(passing.output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
      checks: Array<{ id: string; status: string }>;
    };
    expect(passed.checks.find((check) => check.id === "last_match_after_cutoff")?.status).toBe("PASS");
  });

  it("keeps the content checksum stable when only the generation timestamp changes", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(17)] },
      { label: "B", players: [row(17)] },
    ]);
    const first = await buildPlayerResearchDataset({
      repoRoot: fixture.root,
      outputDirectory: path.join(fixture.root, "out-a"),
      sources: [fixture.source],
      generatedAt: "2026-11-17T00:00:00.000Z",
    });
    const second = await buildPlayerResearchDataset({
      repoRoot: fixture.root,
      outputDirectory: path.join(fixture.root, "out-b"),
      sources: [fixture.source],
      generatedAt: "2026-11-17T05:00:00.000Z",
    });
    expect(first.contentChecksum).toBe(second.contentChecksum);
    expect(first.manifest.generation.generatedAt).not.toBe(second.manifest.generation.generatedAt);
    const left = await readFile(path.join(fixture.root, "out-a/premier-league/2022-2023/snapshots", fileName(CUTOFF_A)), "utf8");
    const right = await readFile(path.join(fixture.root, "out-b/premier-league/2022-2023/snapshots", fileName(CUTOFF_A)), "utf8");
    expect(left).toBe(right);
    expect(left).not.toContain("2026-11-17T00:00:00.000Z");

    const manifestBefore = await readFile(path.join(fixture.root, "out-a/manifest.json"), "utf8");
    const repeated = await buildPlayerResearchDataset({
      repoRoot: fixture.root,
      outputDirectory: path.join(fixture.root, "out-a"),
      sources: [fixture.source],
      generatedAt: "2026-11-17T09:00:00.000Z",
    });
    expect(repeated.status).toBe("unchanged");
    expect(await readFile(path.join(fixture.root, "out-a/manifest.json"), "utf8")).toBe(manifestBefore);

    await rm(fixture.experiments, { recursive: true, force: true });
    await writePages(fixture.experiments, [
      { label: "A", players: [row(17, { goals: 9 })] },
      { label: "B", players: [row(17, { goals: 9 })] },
    ]);
    await expect(
      buildPlayerResearchDataset({
        repoRoot: fixture.root,
        outputDirectory: path.join(fixture.root, "out-a"),
        sources: [fixture.source],
      }),
    ).rejects.toBeInstanceOf(ResearchDatasetWriteError);
    expect(await readFile(path.join(fixture.root, "out-a/manifest.json"), "utf8")).toBe(manifestBefore);
  });

  it("keeps the source file, page, and checksum on every row", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", page: 1, maxPage: 2, players: [row(18)], total: 2 },
      { label: "A", page: 2, maxPage: 2, players: [row(19)], total: 2 },
      { label: "B", players: [row(18), row(19)] },
    ]);
    const before = await hashDirectory(fixture.experiments);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    expect(await hashDirectory(fixture.experiments)).toBe(before);
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    const second = snapshot.records.find((record) => record.providerPlayerId === "19");
    expect(second?.lineage.sourcePage).toBe(2);
    expect(second?.lineage.researchDatasetVersion).toBe("player-research-1");
    expect(second?.lineage.ingestionTimestamp).toBe(FETCHED_AT);
    const source = JSON.parse(await readFile(path.join(fixture.root, second?.lineage.sourceFile ?? ""), "utf8")) as { checksum: string; payload: unknown };
    expect(second?.lineage.sourceChecksum).toBe(source.checksum);
    expect(source.checksum).toBe(sha256(source.payload));
  });

  it("reports null, zero, unresolved clubs, and missing last-match timestamps separately", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      {
        label: "A",
        players: [
          row(20, { goals: 0, appearances: 3, lastMatch: 0, club: 0 }),
          row(21, { goals: null, appearances: 0, lastMatch: 1_662_000_000, club: 143 }),
        ],
      },
      { label: "B", players: [row(20, { goals: 0, appearances: 3, lastMatch: 0, club: 0 }), row(21, { goals: null, appearances: 0, club: 143 })] },
    ]);
    await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const quality = await readQuality(fixture.output, CUTOFF_A);
    expect(quality.players).toBe(2);
    expect(quality.validPlayerIds).toBe(2);
    expect(quality.duplicatePlayerIds).toEqual([]);
    expect(quality.fields.goals).toMatchObject({ nonNull: 1, nullCount: 1, zeroCount: 1, nonNullPercentage: 50 });
    expect(quality.fields.lastMatchAt.zeroCount).toBeNull();
    expect(quality.unresolvedClubMemberships).toBe(1);
    expect(quality.missingLastMatchAt).toBe(1);
    expect(quality.rawLastMatchTimestampZero).toBe(1);
    expect(quality.appearancesWithMissingLastMatchAt).toBe(1);
    expect(quality.includedInResearchDataset).toBe(true);
  });

  it("does not import the database client or write a production sentinel", async () => {
    const source = await researchSource();
    expect(source).not.toContain("@football-analytics/database");
    expect(source).not.toContain("FootyStatsClient");
    expect(source).not.toContain("prisma.");
    expect(source).not.toContain("PlayerSeasonStatistics");
    expect(source).not.toContain("PlayerStatisticsSnapshot");
    expect(source).not.toContain("PlayerDataObservation");
    const fixture = await createFixture();
    const sentinel = path.join(fixture.root, "PlayerSeasonStatistics.json");
    await writeFile(sentinel, "{\"rows\":1}\n");
    await writePages(fixture.experiments, [
      { label: "A", players: [row(22)] },
      { label: "B", players: [row(22)] },
    ]);
    const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    expect(result.productionTablesMutated).toBe(false);
    expect(await readFile(sentinel, "utf8")).toBe("{\"rows\":1}\n");
  });

  it("does not call the provider while building", async () => {
    const source = await researchSource();
    expect(source).not.toContain("fetch(");
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(23)] },
      { label: "B", players: [row(23)] },
    ]);
    const original = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("provider request");
    };
    try {
      const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
      expect(result.providerRequests).toBe(0);
      expect(result.httpRequests).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
  });

  it("does not modify a prospective prediction file", async () => {
    const source = await researchSource();
    expect(source).not.toContain("prospective/");
    const cli = await readFile(path.join(repoRoot, "apps/api/src/cli/player-research-dataset.ts"), "utf8");
    expect(cli).not.toContain("FootyStatsClient");
    expect(cli).toContain("does not accept --execute");
    const fixture = await createFixture();
    const predictions = path.join(fixture.root, "predictions.json");
    await writeFile(predictions, "{\"model\":\"xgboost_c\"}\n");
    await writePages(fixture.experiments, [
      { label: "A", players: [row(24)] },
      { label: "B", players: [row(24)] },
    ]);
    const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    expect(result.prospectivePredictionsModified).toBe(false);
    expect(result.trainingDatasetsModified).toBe(false);
    expect(await readFile(predictions, "utf8")).toBe("{\"model\":\"xgboost_c\"}\n");
  });

  it("does not mark any row or field as training eligible", async () => {
    const fixture = await createFixture();
    await writePages(fixture.experiments, [
      { label: "A", players: [row(25)] },
      { label: "B", players: [row(25)] },
    ]);
    const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    const snapshot = await readSnapshot(fixture.output, CUTOFF_A);
    expect(result.trainingEligible).toBe(false);
    expect(result.manifest.trainingEligible).toBe(false);
    expect(result.manifest.productionEligible).toBe(false);
    expect(snapshot.trainingEligible).toBe(false);
    expect(snapshot.records.every((record) => record.trainingEligible === false && record.productionEligible === false)).toBe(true);
    const readiness = JSON.parse(await readFile(path.join(fixture.output, "assessments/feature-readiness.json"), "utf8")) as Array<{
      productionSuitability: string;
      verifiedForHistoricalPreMatchModeling: boolean;
      eligibleForProspectiveModeling: boolean;
      historicalPublicationEvidence: string;
    }>;
    expect(readiness.length).toBeGreaterThan(0);
    expect(readiness.every((field) => field.productionSuitability === "NOT_ELIGIBLE")).toBe(true);
    expect(readiness.every((field) => field.verifiedForHistoricalPreMatchModeling === false && field.eligibleForProspectiveModeling === false)).toBe(true);
    expect(readiness.every((field) => field.historicalPublicationEvidence === "UNVERIFIED")).toBe(true);
  });

  it("keeps the current observation catalog out of the reconstructed rows", async () => {
    const fixture = await createFixture();
    const report = path.join(fixture.root, "max-time-validation.json");
    await writeFile(
      report,
      JSON.stringify({
        storedCurrentObservation: {
          collectionDate: "2026-11-09",
          playersOnCollectionDate: 533,
          provenance: "CURRENT_OBSERVATION",
          fetchedAt: "2026-11-09T13:33:53.456Z",
          firstObservedAt: "2026-11-09T13:25:33.328Z",
          publishedAt: null,
        },
      }),
    );
    fixture.source.currentObservationReport = report;
    fixture.source.expectedCollectionDate = "2026-11-09";
    await writePages(fixture.experiments, [
      { label: "A", players: [row(26)] },
      { label: "B", players: [row(26)] },
    ]);
    const result = await buildPlayerResearchDataset({ repoRoot: fixture.root, outputDirectory: fixture.output, sources: [fixture.source] });
    expect(result.seasons[0]?.currentObservation).toMatchObject({
      provenance: "CURRENT_OBSERVATION",
      includedInResearchRecords: false,
      relabeled: false,
      reportedPlayerCount: 533,
      publishedAt: null,
      trainingEligible: false,
    });
    expect(result.playerRecordCount).toBe(2);
  });

  it("designs inactive team aggregates and a labeled acquisition comparison", () => {
    const design = teamAggregationDesign();
    expect(design.activated).toBe(false);
    expect(design.computed).toBe(false);
    expect(design.features.map((feature) => feature.id)).toEqual([
      "team_player_goals_asof",
      "team_player_assists_asof",
      "team_player_minutes_asof",
      "team_player_appearance_coverage",
      "top_scorer_contribution",
      "squad_minutes_concentration",
      "squad_goal_concentration",
    ]);
    expect(design.features.every((feature) => feature.activated === false && feature.computed === false)).toBe(true);

    const cost = ingestionCostComparison();
    const leagueSeasons = INGESTION_ASSUMPTIONS.leagues.length * INGESTION_ASSUMPTIONS.seasonsPerLeague;
    expect(cost.authorized).toBe(false);
    expect(cost.strategies.find((strategy) => strategy.id === "A_MATCHDAY")).toMatchObject({
      storedSnapshots: leagueSeasons * 38,
      successfulRequests: leagueSeasons * 38 * 4,
      storageBytes: leagueSeasons * 38 * 4 * 450_000,
      authorized: false,
    });
    expect(cost.strategies.find((strategy) => strategy.id === "C_SPARSE")?.successfulRequests).toBe(leagueSeasons * 3 * 4);
    expect(cost.strategies.find((strategy) => strategy.id === "D_HYBRID")?.successfulRequests).toBeNull();

    const associated = associateSnapshotWithPredictionCutoff({
      predictionCutoff: "2023-01-15T00:00:00.000Z",
      snapshots: [
        { requestedCutoff: CUTOFF_A, fetchedAt: FETCHED_AT, firstObservedAt: null, publishedAt: null, provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" },
        { requestedCutoff: CUTOFF_B, fetchedAt: FETCHED_AT, firstObservedAt: null, publishedAt: null, provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" },
        { requestedCutoff: null, fetchedAt: "2026-11-09T13:33:53.456Z", firstObservedAt: "2026-11-09T13:25:33.328Z", publishedAt: null, provenance: "CURRENT_OBSERVATION" },
      ],
    });
    expect(associated.selectedRequestedCutoff).toBe(CUTOFF_A);
    expect(associated.retrospectiveAssociation).toBe(true);
    expect(associated.productionEligible).toBe(false);
    const tooEarly = associateSnapshotWithPredictionCutoff({
      predictionCutoff: "2022-09-01T00:00:00.000Z",
      snapshots: [
        { requestedCutoff: CUTOFF_A, fetchedAt: "2022-09-15T00:00:00.000Z", firstObservedAt: null, publishedAt: null, provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT" },
      ],
    });
    expect(tooEarly.selectedRequestedCutoff).toBeNull();
    expect(tooEarly.productionEligible).toBe(false);
  });

  it("builds the stored Premier League snapshots without requesting FootyStats", async () => {
    const historical = path.join(repoRoot, "services/ml/artifacts/player_data/experiments/max-time-2022-2023");
    const current = path.join(repoRoot, "services/ml/artifacts/player_data/experiments/max-time");
    if (!existsSync(historical) || !existsSync(current)) {
      return;
    }
    const before = await hashDirectory(historical);
    const output = await mkdtemp(path.join(tmpdir(), "player-research-real-"));
    const original = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("provider request");
    };
    try {
      const result = await buildPlayerResearchDataset({
        repoRoot,
        outputDirectory: output,
        generatedAt: "2026-11-17T10:00:00.000Z",
      });
      expect(result.providerRequests).toBe(0);
      expect(result.productionTablesMutated).toBe(false);
      expect(result.trainingEligible).toBe(false);
      expect(result.playerRecordCount).toBe(526 + 662 + 502 + 528);
      const season2022 = result.seasons.find((season) => season.seasonName === "2022/2023");
      const season2026 = result.seasons.find((season) => season.seasonName === "2026/2027");
      expect(season2022?.cutoffs.map((cutoff) => [cutoff.requestedCutoff, cutoff.publishedPlayers])).toEqual([
        [CUTOFF_A, 526],
        [CUTOFF_B, 662],
      ]);
      expect(season2026?.cutoffs.map((cutoff) => cutoff.publishedPlayers)).toEqual([502, 528]);
      expect(season2026?.currentObservation).toMatchObject({
        provenance: "CURRENT_OBSERVATION",
        includedInResearchRecords: false,
        reportedPlayerCount: 533,
        publishedAt: null,
      });
      const validation = JSON.parse(await readFile(path.join(output, "premier-league/2022-2023/reports/historical-validation.json"), "utf8")) as {
        status: string;
        verifiedTransfers: unknown[];
        clubIdentifierChanges: Array<{ classification: string }>;
        statisticalComparison: {
          playersCompared: number;
          playersWithChangedStatistics: number;
          playersWithUnchangedStatistics: number;
          playersExcludedForMissingValues: number;
          totalFieldChanges: number;
        } | null;
        checks: Array<{ id: string; status: string }>;
      };
      expect(validation.statisticalComparison).toMatchObject({
        playersCompared: 526,
        playersWithChangedStatistics: 436,
        playersWithUnchangedStatistics: 12,
        playersExcludedForMissingValues: 78,
        totalFieldChanges: 3412,
      });
      expect(validation.checks.find((check) => check.id === "cumulative_decreases")?.status).toBe("PASS");
      expect(validation.checks.find((check) => check.id === "checksums")?.status).toBe("PASS");
      expect(validation.verifiedTransfers).toEqual([]);
      expect(validation.clubIdentifierChanges).toHaveLength(11);
      expect(validation.clubIdentifierChanges.every((change) => change.classification === "UNRESOLVED_CLUB_ID_LATER_OBSERVED")).toBe(true);
      expect(validation.status).toBe("PARTIAL");
      expect(await hashDirectory(historical)).toBe(before);
    } finally {
      globalThis.fetch = original;
    }
  });
});

async function researchSource(): Promise<string> {
  const directory = path.join(repoRoot, "apps/api/src/ingestion/players/research");
  const names = (await readdir(directory)).filter((name) => name.endsWith(".ts"));
  const files = await Promise.all(names.map(async (name) => readFile(path.join(directory, name), "utf8")));
  return files.join("\n");
}

interface Fixture {
  root: string;
  experiments: string;
  output: string;
  source: ResearchSource;
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "player-research-"));
  const experiments = path.join(root, "experiments");
  const output = path.join(root, "research");
  await writeFile(path.join(root, ".keep"), "");
  return {
    root,
    experiments,
    output,
    source: {
      competitionKey: "premier-league",
      competitionName: "Premier League",
      country: "England",
      seasonName: "2022/2023",
      seasonSlug: "2022-2023",
      providerSeasonId: SEASON_ID,
      directory: experiments,
      cutoffA: CUTOFF_A,
      cutoffB: CUTOFF_B,
      currentObservationReport: null,
      expectedCollectionDate: null,
    },
  };
}

function row(id: number, overrides: {
  name?: string;
  club?: number | null;
  appearances?: number | null;
  minutes?: number | null;
  minutesHome?: number | null;
  minutesAway?: number | null;
  goals?: number | null;
  assists?: number | null;
  yellow?: number | null;
  red?: number | null;
  cleanSheets?: number | null;
  conceded?: number | null;
  lastMatch?: number | null;
} = {}): Record<string, unknown> {
  const record: Record<string, unknown> = {
    id,
    full_name: overrides.name ?? `Player ${id}`,
    club_team_id: overrides.club === undefined ? 143 : overrides.club,
    club_team_2_id: -1,
    competition_id: Number(SEASON_ID),
    appearances_overall: overrides.appearances === undefined ? 1 : overrides.appearances,
    minutes_played_overall: overrides.minutes === undefined ? 90 : overrides.minutes,
    minutes_played_home: overrides.minutesHome === undefined ? 90 : overrides.minutesHome,
    minutes_played_away: overrides.minutesAway === undefined ? 0 : overrides.minutesAway,
    goals_overall: overrides.goals === undefined ? 0 : overrides.goals,
    assists_overall: overrides.assists === undefined ? 0 : overrides.assists,
    yellow_cards_overall: overrides.yellow === undefined ? 0 : overrides.yellow,
    red_cards_overall: overrides.red === undefined ? 0 : overrides.red,
    clean_sheets_overall: overrides.cleanSheets === undefined ? 0 : overrides.cleanSheets,
    conceded_overall: overrides.conceded === undefined ? 0 : overrides.conceded,
    last_match_timestamp: overrides.lastMatch === undefined ? 1_662_000_000 : overrides.lastMatch,
  };
  if (overrides.club === null) {
    delete record.club_team_id;
  }
  return record;
}

async function writePages(directory: string, pages: Array<{
  label: "A" | "B";
  page?: number;
  maxPage?: number;
  players: Array<Record<string, unknown>>;
  total?: number;
  checksum?: string;
}>): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(directory, { recursive: true });
  for (const spec of pages) {
    const page = spec.page ?? 1;
    const cutoff = spec.label === "A" ? CUTOFF_A : CUTOFF_B;
    const maxTime = maxTimeQueryValue(cutoff);
    const payload = {
      data: spec.players,
      pager: {
        current_page: page,
        max_page: spec.maxPage ?? 1,
        results_per_page: 200,
        total_results: spec.total ?? spec.players.length,
      },
    };
    const checksum = spec.checksum ?? sha256(payload);
    const envelope = {
      provider: "footystats",
      label: spec.label,
      seasonId: SEASON_ID,
      requestedCutoff: cutoff,
      maxTimeParameter: maxTime,
      maxTimeFormat: "unix_seconds",
      classification: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
      semantics: "UNVERIFIED",
      productionTablesWritten: false,
      fetchedAt: FETCHED_AT,
      requestParameters: { season_id: SEASON_ID, page, include: "stats", max_time: maxTime },
      payload,
      checksum,
    };
    await writeFile(path.join(directory, `${spec.label}-${maxTime}-page${page}-${checksum}.json`), JSON.stringify(envelope));
  }
}

async function readSnapshot(output: string, cutoff: string): Promise<ResearchSnapshotFile> {
  return JSON.parse(await readFile(path.join(output, "premier-league/2022-2023/snapshots", fileName(cutoff)), "utf8")) as ResearchSnapshotFile;
}

async function readQuality(output: string, cutoff: string): Promise<{
  players: number;
  validPlayerIds: number;
  duplicatePlayerIds: string[];
  fields: { goals: { nonNull: number; nullCount: number; zeroCount: number | null; nonNullPercentage: number | null }; lastMatchAt: { zeroCount: number | null } };
  unresolvedClubMemberships: number;
  missingLastMatchAt: number;
  rawLastMatchTimestampZero: number;
  appearancesWithMissingLastMatchAt: number;
  includedInResearchDataset: boolean;
}> {
  const reports = JSON.parse(await readFile(path.join(output, "premier-league/2022-2023/reports/field-completeness.json"), "utf8")) as Array<{ requestedCutoff: string }>;
  const report = reports.find((item) => item.requestedCutoff === cutoff);
  if (!report) {
    throw new Error(`Missing quality report for ${cutoff}`);
  }
  return report as Awaited<ReturnType<typeof readQuality>>;
}

function fileName(cutoff: string): string {
  return `${cutoff.replaceAll(":", "-")}.json`;
}

async function hashDirectory(directory: string): Promise<string> {
  const names = (await readdir(directory)).sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(name);
    hash.update(await readFile(path.join(directory, name)));
  }
  return hash.digest("hex");
}
