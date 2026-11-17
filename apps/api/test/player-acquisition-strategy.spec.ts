import { describe, expect, it } from "vitest";
import { buildStrategyReport, recommendHistoricalStrategy, recommendProspectiveStrategy, type HistoricalStrategyReport } from "../src/ingestion/players/strategy/build.js";
import { summarizeCoverage } from "../src/ingestion/players/strategy/coverage.js";
import { estimateRequests } from "../src/ingestion/players/strategy/estimate.js";
import type { StrategyFixture } from "../src/ingestion/players/strategy/fixtures.js";
import { sameCounts } from "../src/ingestion/players/strategy/load.js";
import { assessProspectiveResearchAvailability } from "../src/ingestion/players/strategy/provenance-policy.js";
import { planProspective } from "../src/ingestion/players/strategy/prospective.js";
import { matchdayClusters, planHistoricalSnapshots } from "../src/ingestion/players/strategy/schedules.js";
import { selectAsOf, selectSnapshot } from "../src/ingestion/players/strategy/selection.js";
import { predictionCutoffIso } from "../src/ingestion/players/strategy/time.js";
import { attachEvidenceStatus, buildValidationPilot, type PilotPlayer } from "../src/ingestion/players/strategy/validation-pilot.js";
import { playerSnapshotUsableBeforeCutoff } from "../src/ingestion/players/provenance.js";

function fixture(overrides: Partial<StrategyFixture> = {}): StrategyFixture {
  return {
    competitionKey: "premier-league",
    competitionName: "Premier League",
    country: "England",
    seasonName: "2022/2023",
    matchId: "match-1",
    kickoffTime: "2023-01-15T15:00:00.000Z",
    kickoffPrecision: "INSTANT",
    status: "FINISHED",
    ...overrides,
  };
}

function player(overrides: Partial<PilotPlayer> = {}): PilotPlayer {
  return {
    providerPlayerId: "1",
    playerName: "Player",
    requestedCutoff: "2023-03-01T00:00:00.000Z",
    appearances: 20,
    minutesPlayed: 1800,
    goals: 2,
    assists: 1,
    yellowCards: 1,
    redCards: 0,
    cleanSheets: 0,
    goalsConceded: 10,
    lastMatchAt: "2023-02-20T15:00:00.000Z",
    rawClubTeamId: "10",
    membershipClassification: "OBSERVED_CLUB_IDENTIFIER",
    suspectedClubChange: false,
    ...overrides,
  };
}

describe("as-of snapshot selection", () => {
  it("keeps the prediction cutoff one day before kickoff and rejects a snapshot between them", () => {
    const kickoff = "2023-01-15T15:00:00.000Z";
    const cutoff = predictionCutoffIso(kickoff, 24);
    expect(cutoff).toBe("2023-01-14T15:00:00.000Z");
    expect(cutoff).not.toBe(kickoff);
    const between = selectSnapshot(["2023-01-14T18:00:00.000Z"], cutoff);
    expect(between).toBeNull();
    const exact = selectSnapshot([cutoff], cutoff);
    expect(exact).toBeNull();
    const earlier = selectSnapshot(["2023-01-01T00:00:00.000Z", "2023-01-20T00:00:00.000Z"], cutoff);
    expect(earlier).toBe("2023-01-01T00:00:00.000Z");
  });

  it("does not carry a snapshot across a season or competition boundary", () => {
    const nextSeason = fixture({ seasonName: "2023/2024", kickoffTime: "2023-08-12T14:00:00.000Z", matchId: "opening" });
    const selected = selectAsOf({
      fixture: nextSeason,
      cutoffHours: 24,
      snapshots: [
        { competitionKey: "premier-league", seasonName: "2022/2023", requestedCutoff: "2023-05-20T00:00:00.000Z" },
        { competitionKey: "la-liga", seasonName: "2023/2024", requestedCutoff: "2023-08-01T00:00:00.000Z" },
      ],
    });
    expect(selected.covered).toBe(false);
    expect(selected.requestedCutoff).toBeNull();
  });

  it("reports a missing snapshot as uncovered and an old snapshot as stale", () => {
    const match = fixture();
    const missing = summarizeCoverage({ fixtures: [match], snapshots: [], cutoffHours: 24, label: "SIMULATED_ACQUISITION" });
    expect(missing.finished.uncovered).toBe(1);
    expect(missing.finished.covered).toBe(0);
    expect(missing.playerStatisticsFabricated).toBe(false);

    const old = summarizeCoverage({
      fixtures: [match],
      snapshots: [{ competitionKey: "premier-league", seasonName: "2022/2023", requestedCutoff: "2022-11-01T00:00:00.000Z" }],
      cutoffHours: 24,
      label: "SIMULATED_ACQUISITION",
    });
    expect(old.finished.covered).toBe(1);
    expect(old.finished.olderThan30Days).toBe(1);
    expect(old.finished.maximumAgeDays).toBeGreaterThan(30);
  });

  it("keeps postponed fixtures out of the finished denominator and uses the stored kickoff", () => {
    const postponed = fixture({ status: "POSTPONED", matchId: "postponed", kickoffTime: "2023-02-01T15:00:00.000Z" });
    const summary = summarizeCoverage({
      fixtures: [fixture(), postponed, fixture({ kickoffPrecision: "DATE_ONLY", matchId: "date-only" })],
      snapshots: [{ competitionKey: "premier-league", seasonName: "2022/2023", requestedCutoff: "2023-02-02T00:00:00.000Z" }],
      cutoffHours: 24,
      label: "ACTUAL_STORED_SNAPSHOTS",
    });
    expect(summary.finished.matches).toBe(1);
    expect(summary.finished.uncovered).toBe(1);
    expect(summary.postponed.matches).toBe(1);
    expect(summary.postponed.uncovered).toBe(1);
    expect(summary.excludedNonInstant).toBe(1);
  });

  it("builds different matchday counts from the actual dates", () => {
    const weekend = [
      fixture({ matchId: "fri", kickoffTime: "2022-08-05T19:00:00.000Z" }),
      fixture({ matchId: "sun", kickoffTime: "2022-08-07T13:00:00.000Z" }),
    ];
    const split = [
      fixture({ matchId: "tue", kickoffTime: "2022-08-02T19:00:00.000Z", competitionKey: "bundesliga", competitionName: "Bundesliga", country: "Germany" }),
      fixture({ matchId: "sat", kickoffTime: "2022-08-06T13:30:00.000Z", competitionKey: "bundesliga", competitionName: "Bundesliga", country: "Germany" }),
    ];
    expect(matchdayClusters(weekend)).toHaveLength(1);
    expect(matchdayClusters(split)).toHaveLength(2);
    const dense = Array.from({ length: 6 }, (_, index) =>
      fixture({
        matchId: `dense-${index}`,
        kickoffTime: new Date(Date.parse("2022-08-01T15:00:00.000Z") + index * 2 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    );
    expect(matchdayClusters(dense).length).toBeGreaterThan(1);
    const planned = planHistoricalSnapshots({ strategyId: "BEFORE_EACH_MATCHDAY", fixtures: [...weekend, ...split], cutoffHours: 24 });
    expect(planned.filter((snapshot) => snapshot.competitionKey === "premier-league")).toHaveLength(1);
    expect(planned.filter((snapshot) => snapshot.competitionKey === "bundesliga")).toHaveLength(2);
  });
});

describe("request estimates", () => {
  it("prices uncached snapshots at the assumed four pages and reuses an exact cached cutoff", () => {
    const planned = [
      { competitionKey: "la-liga", competitionName: "La Liga", seasonName: "2018/2019", requestedCutoff: "2018-10-01T00:00:00.000Z", strategyId: "MONTHLY" as const },
      { competitionKey: "premier-league", competitionName: "Premier League", seasonName: "2022/2023", requestedCutoff: "2022-10-01T00:00:00.000Z", strategyId: "MONTHLY" as const },
    ];
    const estimate = estimateRequests({ planned });
    expect(estimate.assumedPagesPerUncachedSnapshot).toBe(4);
    expect(estimate.cachedPagesReused).toBe(3);
    expect(estimate.newSuccessfulRequests).toBe(4);
    expect(estimate.maximumHttpAttemptsIncludingOneRetry).toBe(8);
    expect(estimate.storageBytesForNewPages).toBe(4 * 450_000);
    expect(estimate.authorized).toBe(false);
    expect(estimate.estimateNotObservedPager).toBe(true);
  });
});

describe("independent validation evidence", () => {
  it("stays unverified unless a source, a date, and a reference value are all present", () => {
    expect(attachEvidenceStatus({ reference: { goals: null }, evidenceSource: null, evidenceDate: null })).toBe("UNVERIFIED");
    expect(attachEvidenceStatus({ reference: { goals: 4 }, evidenceSource: null, evidenceDate: "2026-11-17" })).toBe("UNVERIFIED");
    expect(attachEvidenceStatus({ reference: { goals: 4 }, evidenceSource: "reviewed extract", evidenceDate: "2026-11-17" })).toBe("REFERENCE_PRESENT_NOT_COMPARED");
  });

  it("samples every requested stratum without inventing reference statistics", () => {
    const later = [
      ...["a", "b", "c", "d", "e"].map((id) => player({ providerPlayerId: id, rawClubTeamId: "0" })),
      ...["f", "g", "h"].map((id) => player({ providerPlayerId: id, appearances: 0, minutesPlayed: 0, goals: 0 })),
      ...["i", "j", "k"].map((id) =>
        player({ providerPlayerId: id, appearances: 10, minutesPlayed: 900, goals: 0, assists: 0, goalsConceded: 12, cleanSheets: 2 }),
      ),
      ...["l", "m", "n"].map((id) => player({ providerPlayerId: id, goals: 12 })),
      ...["o", "p", "q"].map((id) => player({ providerPlayerId: id, appearances: 3, minutesPlayed: 120, goals: 0 })),
      ...["r", "s"].map((id) => player({ providerPlayerId: id, appearances: 24, minutesPlayed: 2100, goals: 1 })),
    ];
    const earlier = later.map((row) => ({ ...row, requestedCutoff: "2022-10-01T00:00:00.000Z", rawClubTeamId: row.rawClubTeamId === "0" ? "0" : row.rawClubTeamId }));
    const first = buildValidationPilot({
      earlier,
      later,
      earlierCutoff: "2022-10-01T00:00:00.000Z",
      laterCutoff: "2023-03-01T00:00:00.000Z",
      localPlayerMatchRows: 0,
      localDatedMemberships: 0,
    });
    const second = buildValidationPilot({
      earlier,
      later,
      earlierCutoff: "2022-10-01T00:00:00.000Z",
      laterCutoff: "2023-03-01T00:00:00.000Z",
      localPlayerMatchRows: 0,
      localDatedMemberships: 0,
    });
    expect(first.rows.map((row) => row.providerPlayerId)).toEqual(second.rows.map((row) => row.providerPlayerId));
    expect(new Set(first.rows.map((row) => row.stratum)).size).toBe(6);
    expect(first.rows.every((row) => row.validationStatus === "UNVERIFIED" && row.independentReference.goals === null && row.referenceValuesInvented === false)).toBe(true);
    expect(first.verifiedTransfersIdentified).toBe(0);
    expect(first.rows.filter((row) => row.stratum === "club_identifier_unresolved_or_changed")).toHaveLength(4);
    expect(first.rows.every((row) => row.eventChronologyStatus === "UNVERIFIED" && row.publicationTimeStatus === "UNVERIFIED")).toBe(true);
  });
});

describe("prospective availability", () => {
  const cutoff = "2026-12-01T12:00:00.000Z";
  const page = (pageNumber: number, at: string) => ({ page: pageNumber, fetchedAt: at, firstObservedAt: at, checksum: `sum-${pageNumber}` });

  it("rejects a later page and does not backdate the snapshot to the earlier page", () => {
    const decision = assessProspectiveResearchAvailability({
      kind: "PROSPECTIVE_OBSERVATION",
      publishedAt: null,
      requestedCutoff: "2026-11-01T00:00:00.000Z",
      pages: [page(1, "2026-11-30T10:00:00.000Z"), page(2, "2026-12-01T13:00:00.000Z")],
      requiredPages: 2,
      predictionCutoff: cutoff,
      freshnessThresholdDays: 14,
      lastMatchAt: "2026-11-29T15:00:00.000Z",
    });
    expect(decision.researchEligible).toBe(false);
    expect(decision.reason).toBe("page_received_at_or_after_prediction_cutoff");
    expect(decision.observationTime).toBeNull();
    expect(decision.publishedAt).toBeNull();
    expect(decision.publishedAtFabricated).toBe(false);
    expect(decision.requestedCutoffUsedAsObservationTime).toBe(false);
    expect(decision.productionEligible).toBe(false);
  });

  it("accepts a complete local receipt for research and still rejects it in production without publishedAt", () => {
    const decision = assessProspectiveResearchAvailability({
      kind: "PROSPECTIVE_OBSERVATION",
      publishedAt: null,
      requestedCutoff: null,
      pages: [page(1, "2026-11-30T10:00:00.000Z"), page(2, "2026-11-30T10:05:00.000Z")],
      requiredPages: 2,
      predictionCutoff: cutoff,
      freshnessThresholdDays: 14,
      lastMatchAt: "2026-11-29T15:00:00.000Z",
    });
    expect(decision.researchEligible).toBe(true);
    expect(decision.observationTime).toBe("2026-11-30T10:05:00.000Z");
    expect(decision.productionEligible).toBe(false);
    expect(decision.productionReason).toBe("current_observation_has_no_publication_time");
    const production = playerSnapshotUsableBeforeCutoff({
      provenance: "CURRENT_OBSERVATION",
      asOf: null,
      publishedAt: null,
      firstObservedAt: new Date("2026-11-30T10:00:00.000Z"),
      cutoff: new Date(cutoff),
    });
    expect(production.usable).toBe(false);
  });

  it("does not reclassify a reconstructed snapshot when its requested cutoff is before the prediction", () => {
    const decision = assessProspectiveResearchAvailability({
      kind: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
      publishedAt: null,
      requestedCutoff: "2022-10-01T00:00:00.000Z",
      pages: [page(1, "2026-11-10T12:00:00.000Z")],
      requiredPages: 1,
      predictionCutoff: cutoff,
      freshnessThresholdDays: 14,
      lastMatchAt: "2022-09-30T15:00:00.000Z",
    });
    expect(decision.researchEligible).toBe(false);
    expect(decision.reason).toBe("historical_reconstruction_is_not_reclassified");
    expect(decision.historicalSnapshotReclassified).toBe(false);
  });
});

describe("strategy report boundaries", () => {
  it("recommends the cheapest schedule that stays inside seven days", () => {
    const selected = recommendHistoricalStrategy([
      strategy("THREE_PER_SEASON", 100, 80, 40, 90, 80),
      strategy("WEEKLY", 400, 100, 100, 0, 0),
      strategy("BEFORE_EACH_MATCHDAY", 900, 100, 100, 0, 0),
    ]);
    expect(selected.id).toBe("WEEKLY");
  });

  it("does not refresh blank weeks in the fixture-aware plan and does not call a provider", () => {
    const fixtures = [
      fixture({ matchId: "one", kickoffTime: "2026-12-05T15:00:00.000Z", seasonName: "2026/2027" }),
      fixture({ matchId: "two", kickoffTime: "2026-12-26T15:00:00.000Z", seasonName: "2026/2027" }),
    ];
    const ceilings = [{ competitionKey: "premier-league", pages: 3, pagesSource: "OBSERVED_COMPLETED_CHECKPOINT" as const }];
    const daily = planProspective({ strategyId: "DAILY", fixtures, asOf: "2026-11-17T00:00:00.000Z", cutoffHours: 24, pageCeilings: ceilings });
    const aware = planProspective({ strategyId: "FIXTURE_AWARE", fixtures, asOf: "2026-11-17T00:00:00.000Z", cutoffHours: 24, pageCeilings: ceilings });
    expect(daily.refreshesDuringBlankWeeks).toBeGreaterThan(0);
    expect(aware.refreshesDuringBlankWeeks).toBe(0);
    expect(aware.uncoveredRemainingFixtures).toBe(0);
    expect(aware.coveredRemainingFixtures).toBe(2);
    expect(aware.skipsUnchangedLaterPages).toBe(false);
    expect(aware.pageOneChecksumProvesLaterPagesUnchanged).toBe(false);
    expect(aware.minimumSuccessfulRequests).toBe(aware.ceilingSuccessfulRequests);
    expect(aware.note).toContain("later pages are still required");
    const recommendation = recommendProspectiveStrategy([daily, aware]);
    expect(recommendation.id).toBe("FIXTURE_AWARE");

    const report = buildStrategyReport({
      fixtures,
      research: null,
      observedPagesByCompetition: new Map([["premier-league", 3]]),
      localEvidence: { currentPlayerSeasonRows: null, premierLeague2022PlayerMatchRows: null, premierLeague2022DatedMemberships: null },
      config: { currentSeasonPlayerIngestionEnabled: false, playerIngestionConfigEnabled: true, historicalSnapshots: false },
      tableCountsUnchanged: true,
      asOf: "2026-11-17T00:00:00.000Z",
    });
    expect(report.providerRequests).toBe(0);
    expect(report.httpRequests).toBe(0);
    expect(report.predictionsModified).toBe(false);
    expect(report.modelsTrained).toBe(false);
    expect(report.playerStatisticsFabricated).toBe(false);
    expect(report.historicalSnapshotsEnabled).toBe(false);
    expect(report.featureCatalog.activated).toBe(false);
    expect(report.featureCatalog.features.every((feature) => feature.productionEligibility === "NOT_ELIGIBLE" && feature.activated === false && feature.computed === false)).toBe(true);
    expect(report.featureCatalog.features.some((feature) => feature.id === "squad_average_age" && feature.sourceStatus === "MISSING")).toBe(true);
    expect(report.provenancePolicy.productionFunctionModified).toBe(false);
  });

  it("treats equal guarded counts as unchanged", () => {
    expect(sameCounts({ Match: 1, ProspectivePrediction: 2 }, { Match: 1, ProspectivePrediction: 2 })).toBe(true);
    expect(sameCounts({ Match: 1 }, { Match: 2 })).toBe(false);
  });
});

function strategy(
  id: HistoricalStrategyReport["id"],
  requests: number,
  covered: number,
  early: number,
  older7: number,
  older14: number,
): HistoricalStrategyReport {
  return {
    id,
    estimate: { newSuccessfulRequests: requests },
    simulated: {
      finished: {
        coveredPercentage: covered,
        earlySeasonCoveredPercentage: early,
        olderThan7DaysPercentage: older7,
        olderThan14DaysPercentage: older14,
      },
    },
  } as HistoricalStrategyReport;
}
