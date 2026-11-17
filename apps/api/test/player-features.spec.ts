import { describe, expect, it } from "vitest";
import { planProspective } from "../src/ingestion/players/strategy/prospective.js";
import { buildFeatureMatrix } from "../src/ingestion/players/features/matrix.js";
import { strictTemporalFailure } from "../src/ingestion/players/features/policies.js";
import { comparePlayerId, computeSquadMath, normalizedDepthShare } from "../src/ingestion/players/features/squad.js";
import type { FeatureFixture, FeaturePlayer, FeatureSnapshot } from "../src/ingestion/players/features/types.js";

describe("squad feature math", () => {
  it("computes concentration, scorer shares, depth, and active players", () => {
    const math = computeSquadMath(
      [
        player("2", 5, 900),
        player("10", 5, 450),
        player("3", 1, 100),
        player("4", 1, 0),
      ],
      450,
    );
    expect(math.values.squad_goal_concentration).toBeCloseTo((5 / 12) ** 2 + (5 / 12) ** 2 + (1 / 12) ** 2 + (1 / 12) ** 2);
    expect(math.values.top_scorer_goal_share).toBeCloseTo(5 / 12);
    expect(math.values.top3_scorers_goal_share).toBeCloseTo(11 / 12);
    expect(math.top3PlayersIncluded).toBe(3);
    expect(math.values.squad_depth).toBe(2);
    expect(math.values.squad_active_players).toBe(3);
    expect(comparePlayerId("2", "10")).toBe(-1);
  });

  it("keeps a zero goal sum and a zero minute sum null, and keeps a genuine zero count", () => {
    const early = computeSquadMath([player("1", 0, 0), player("2", 0, 90)], 450);
    expect(early.values.squad_goal_concentration).toBeNull();
    expect(early.reasons.squad_goal_concentration).toBe("ZERO_DENOMINATOR");
    expect(early.values.top_scorer_goal_share).toBeNull();
    expect(early.values.top3_scorers_goal_share).toBeNull();
    expect(early.values.squad_minutes_concentration).not.toBeNull();
    expect(early.values.squad_depth).toBe(0);
    expect(early.values.squad_active_players).toBe(1);

    const noMinutes = computeSquadMath([player("1", 0, 0), player("2", 0, 0)], 450);
    expect(noMinutes.values.squad_minutes_concentration).toBeNull();
    expect(noMinutes.reasons.squad_minutes_concentration).toBe("ZERO_DENOMINATOR");
    expect(noMinutes.values.squad_depth).toBe(0);
    expect(noMinutes.values.squad_active_players).toBe(0);
  });

  it("does not replace a missing statistic with zero", () => {
    const missing = computeSquadMath([player("1", null, 500), player("2", 3, 500)], 450);
    expect(missing.values.squad_goal_concentration).toBeNull();
    expect(missing.reasons.top_scorer_goal_share).toBe("MISSING_STATISTIC");
    expect(missing.values.squad_depth).toBe(2);
  });

  it("rejects a negative statistic and an empty squad", () => {
    const negative = computeSquadMath([player("1", -1, 100)], 450);
    expect(negative.reasons.squad_goal_concentration).toBe("NEGATIVE_STATISTIC");
    const empty = computeSquadMath([], 450);
    expect(empty.reasons.squad_active_players).toBe("EMPTY_SQUAD");
  });

  it("keeps the normalized depth alternative out of the six feature values", () => {
    const players = [player("1", 1, 900), player("2", 0, 100)];
    const math = computeSquadMath(players, 450);
    expect(math.values.squad_depth).toBe(1);
    expect(normalizedDepthShare(players, 0)).toBeNull();
    expect(normalizedDepthShare(players, 10)).toBeCloseTo(1 / 2);
  });
});

describe("match-level player features", () => {
  it("keeps reconstructed rows exploratory and strict rows null", () => {
    const result = buildFeatureMatrix({
      fixtures: [fixture()],
      snapshots: [snapshot()],
      mappings: [{ providerTeamId: "10", teamId: "home" }, { providerTeamId: "20", teamId: "away" }],
      seasonTeamIds: new Map([["premier-league|2022/2023", ["home", "away"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    const exploratory = result.exploratory[0];
    const strict = result.strict[0];
    expect(exploratory?.features.home_squad_goal_concentration).toBeCloseTo(0.5);
    expect(exploratory?.features.away_squad_goal_concentration).toBeCloseTo(1);
    expect(exploratory?.features.diff_squad_goal_concentration).toBeCloseTo(-0.5);
    expect(exploratory?.exploratoryOnly).toBe(true);
    expect(exploratory?.trainingEligible).toBe(false);
    expect(exploratory?.productionEligible).toBe(false);
    expect(exploratory?.historicalMembershipVerified).toBe(false);
    expect(exploratory?.modelTrainingAuthorized).toBe(false);
    expect(strict?.features.home_squad_goal_concentration).toBeNull();
    expect(strict?.reasons.home_squad_goal_concentration).toBe("UNTRUSTWORTHY_TEMPORAL_PROVENANCE");
    expect(strict?.trainingEligible).toBe(false);
    expect(strict?.historicalMembershipVerified).toBe(false);
    expect(result.coverage.thresholds.find((threshold) => threshold.thresholdDays === null)?.strictVerified).toBe(0);
    expect(result.coverage.thresholds.find((threshold) => threshold.thresholdDays === null)?.exploratoryFeaturesOnly).toBe(1);
  });

  it("nulls the difference when either side is null and ignores another season", () => {
    const result = buildFeatureMatrix({
      fixtures: [fixture({ matchId: "later-season", seasonName: "2023/2024", kickoffTime: "2023-08-20T15:00:00.000Z" })],
      snapshots: [snapshot()],
      mappings: [{ providerTeamId: "10", teamId: "home" }],
      seasonTeamIds: new Map([["premier-league|2023/2024", ["home", "away"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    const row = result.exploratory[0];
    expect(row?.selectedSnapshotCutoff).toBeNull();
    expect(row?.reasons.home_squad_depth).toBe("MISSING_SNAPSHOT");
    expect(row?.features.diff_squad_depth).toBeNull();
    expect(row?.reasons.diff_squad_depth).toBe("BOTH_SIDES_MISSING");
  });

  it("does not use a snapshot at or after the prediction cutoff", () => {
    const result = buildFeatureMatrix({
      fixtures: [fixture({ kickoffTime: "2022-09-20T15:00:00.000Z" })],
      snapshots: [snapshot()],
      mappings: [{ providerTeamId: "10", teamId: "home" }, { providerTeamId: "20", teamId: "away" }],
      seasonTeamIds: new Map([["premier-league|2022/2023", ["home", "away"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    expect(result.exploratory[0]?.selectedSnapshotCutoff).toBeNull();
  });

  it("counts a fresh snapshot separately from an older one", () => {
    const result = buildFeatureMatrix({
      fixtures: [
        fixture({ matchId: "fresh", kickoffTime: "2022-10-05T15:00:00.000Z" }),
        fixture({ matchId: "older", kickoffTime: "2022-11-01T15:00:00.000Z" }),
      ],
      snapshots: [snapshot()],
      mappings: [{ providerTeamId: "10", teamId: "home" }, { providerTeamId: "20", teamId: "away" }],
      seasonTeamIds: new Map([["premier-league|2022/2023", ["home", "away"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    const week = result.coverage.thresholds.find((threshold) => threshold.thresholdDays === 7);
    const unlimited = result.coverage.thresholds.find((threshold) => threshold.thresholdDays === null);
    expect(unlimited?.precedingHistoricalSnapshot).toBe(2);
    expect(unlimited?.exploratoryFeaturesOnly).toBe(2);
    expect(week?.sufficientlyFreshSnapshot).toBe(1);
    expect(week?.exploratoryFeaturesOnly).toBe(1);
  });

  it("withholds unresolved membership from the matrix and keeps a partial aggregate", () => {
    const rows = snapshot().records.map((record) => (record.providerPlayerId === "h2" ? { ...record, membershipClassification: "UNRESOLVED_MEMBERSHIP" as const, providerTeamId: null, rawClubTeamId: "0" } : record));
    const result = buildFeatureMatrix({
      fixtures: [fixture()],
      snapshots: [{ ...snapshot(), records: rows }],
      mappings: [{ providerTeamId: "10", teamId: "home" }, { providerTeamId: "20", teamId: "away" }],
      seasonTeamIds: new Map([["premier-league|2022/2023", ["home", "away"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    expect(result.exploratory[0]?.features.home_squad_goal_concentration).toBeNull();
    expect(result.exploratory[0]?.reasons.home_squad_active_players).toBe("UNRESOLVED_MEMBERSHIP");
    expect(result.partialSquadAggregates.some((partial) => partial.notACompleteSquad && partial.side === "home")).toBe(true);
    expect(result.identity.playersExcluded.unresolvedClubIdentifier).toBe(1);
  });

  it("does not assign a player whose totals may include another club", () => {
    const later = snapshot({
      requestedCutoff: "2023-03-01T00:00:00.000Z",
      selectionInstant: "2023-03-01T00:00:00.000Z",
      records: [
        row("h1", "10", 4, 900, "11"),
        row("a1", "20", 2, 900, "20"),
      ],
    });
    const result = buildFeatureMatrix({
      fixtures: [fixture({ kickoffTime: "2023-03-20T15:00:00.000Z" })],
      snapshots: [snapshot(), later],
      mappings: [{ providerTeamId: "10", teamId: "home" }, { providerTeamId: "11", teamId: "home" }, { providerTeamId: "20", teamId: "away" }],
      seasonTeamIds: new Map([["premier-league|2022/2023", ["home", "away"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    expect(result.exploratory[0]?.selectedSnapshotCutoff).toBe("2023-03-01T00:00:00.000Z");
    expect(result.exploratory[0]?.reasons.home_squad_goal_concentration).toBe("POTENTIAL_CROSS_CLUB_STATISTICS");
    expect(result.exploratory[0]?.features.away_squad_goal_concentration).toBeCloseTo(1);
    expect(result.exploratory[0]?.features.diff_squad_goal_concentration).toBeNull();
    expect(result.identity.resolvedMappingIsVerifiedHistoricalMembership).toBe(false);
    expect(result.identity.nameSimilarityUsed).toBe(false);
  });

  it("reports an ambiguous provider team id and does not guess by name", () => {
    const result = buildFeatureMatrix({
      fixtures: [fixture()],
      snapshots: [snapshot()],
      mappings: [
        { providerTeamId: "10", teamId: "home" },
        { providerTeamId: "10", teamId: "other" },
        { providerTeamId: "20", teamId: "away" },
      ],
      seasonTeamIds: new Map([["premier-league|2022/2023", ["home", "away", "other"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    expect(result.exploratory[0]?.reasons.home_squad_depth).toBe("AMBIGUOUS_TEAM_IDENTITY");
    expect(result.identity.ambiguousProviderTeamIds).toContain("10");
    expect(result.identity.nameSimilarityUsed).toBe(false);
  });

  it("accepts a strict squad only when publication, membership, and club-specific evidence exist", () => {
    const verified = snapshot({
      snapshotProvenance: "VERIFIED_HISTORICAL_SNAPSHOT",
      publishedAt: "2022-09-30T00:00:00.000Z",
      firstObservedAt: "2022-09-30T00:00:00.000Z",
      asOf: "2022-09-30T00:00:00.000Z",
      clubSpecificStatisticsVerified: true,
      historicalMembershipVerified: true,
      records: snapshot().records.map((record) => ({ ...record, verifiedDatedMembership: true })),
    });
    const result = buildFeatureMatrix({
      fixtures: [fixture()],
      snapshots: [verified],
      mappings: [{ providerTeamId: "10", teamId: "home" }, { providerTeamId: "20", teamId: "away" }],
      seasonTeamIds: new Map([["premier-league|2022/2023", ["home", "away"]]]),
      datasetVersion: "player-research-1",
      researchContentChecksum: "abc",
      cutoffHours: 24,
      depthMinutes: 450,
    });
    expect(result.strict[0]?.eligibilityStatus).toBe("STRICT_VERIFIED");
    expect(result.strict[0]?.historicalMembershipVerified).toBe(true);
    expect(result.strict[0]?.trainingEligible).toBe(false);
    expect(result.strict[0]?.productionEligible).toBe(false);
    expect(strictTemporalFailure({
      provenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
      publishedAt: null,
      firstObservedAt: null,
      asOf: "2022-10-01T00:00:00.000Z",
      predictionCutoff: "2022-10-19T15:00:00.000Z",
    })).toBe("UNTRUSTWORTHY_TEMPORAL_PROVENANCE");
  });
});

describe("page one checksum cost", () => {
  it("does not treat a page 1 checksum as proof that later pages are unchanged", () => {
    const plan = planProspective({
      strategyId: "FIXTURE_AWARE",
      fixtures: [
        {
          competitionKey: "premier-league",
          competitionName: "Premier League",
          country: "England",
          seasonName: "2026/2027",
          matchId: "one",
          kickoffTime: "2026-12-05T15:00:00.000Z",
          kickoffPrecision: "INSTANT",
          status: "FINISHED",
        },
      ],
      asOf: "2026-11-17T00:00:00.000Z",
      cutoffHours: 24,
      pageCeilings: [{ competitionKey: "premier-league", pages: 3, pagesSource: "OBSERVED_COMPLETED_CHECKPOINT" }],
    });
    expect(plan.skipsUnchangedLaterPages).toBe(false);
    expect(plan.pageOneChecksumProvesLaterPagesUnchanged).toBe(false);
    expect(plan.minimumSuccessfulRequests).toBe(plan.ceilingSuccessfulRequests);
    expect(plan.authorized).toBe(false);
  });
});

function fixture(overrides: Partial<FeatureFixture> = {}): FeatureFixture {
  return {
    competitionKey: "premier-league",
    competitionName: "Premier League",
    seasonName: "2022/2023",
    matchId: "match-1",
    kickoffTime: "2022-10-20T15:00:00.000Z",
    kickoffPrecision: "INSTANT",
    status: "FINISHED",
    homeTeamId: "home",
    awayTeamId: "away",
    ...overrides,
  };
}

function player(providerPlayerId: string, goals: number | null, minutesPlayed: number | null) {
  return { providerPlayerId, goals, minutesPlayed, goalsInvalid: false, minutesInvalid: false };
}

function row(providerPlayerId: string, providerTeamId: string, goals: number, minutesPlayed: number, rawClubTeamId = providerTeamId): FeaturePlayer {
  return {
    providerPlayerId,
    providerTeamId,
    rawClubTeamId,
    membershipClassification: "OBSERVED_CLUB_IDENTIFIER",
    suspectedClubChange: false,
    verifiedDatedMembership: false,
    goals,
    minutesPlayed,
    appearances: 10,
    lastMatchAt: "2022-09-30T15:00:00.000Z",
    goalsInvalid: false,
    minutesInvalid: false,
  };
}

function snapshot(overrides: Partial<FeatureSnapshot> = {}): FeatureSnapshot {
  return {
    competitionKey: "premier-league",
    competitionName: "Premier League",
    seasonName: "2022/2023",
    requestedCutoff: "2022-10-01T00:00:00.000Z",
    populationClaim: "COMPLETE",
    snapshotProvenance: "RECONSTRUCTED_HISTORICAL_SNAPSHOT",
    publishedAt: null,
    firstObservedAt: null,
    asOf: "2022-10-01T00:00:00.000Z",
    selectionInstant: "2022-10-01T00:00:00.000Z",
    clubSpecificStatisticsVerified: false,
    historicalMembershipVerified: false,
    sourceChecksums: ["checksum-a"],
    records: [row("h1", "10", 3, 900), row("h2", "10", 3, 900), row("a1", "20", 4, 1000)],
    ...overrides,
  };
}
