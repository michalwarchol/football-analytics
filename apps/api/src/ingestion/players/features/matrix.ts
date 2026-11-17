import { selectSnapshot } from "../strategy/selection.js";
import { ageDays, parseInstant, predictionCutoffIso } from "../strategy/time.js";
import { FRESHNESS_THRESHOLDS_DAYS, HOLDOUT_SEASONS_EXCLUDED_FROM_CORRELATION, MATCH_FEATURE_NAMES, SQUAD_FEATURE_IDS, matchFeatureName, type SquadFeatureId } from "./constants.js";
import { indexMappings, resolveIndexedTeam, type ProviderTeamMapping } from "./identity.js";
import { evaluateSquad, strictTemporalFailure, type FeaturePolicy, type SquadEvaluation } from "./policies.js";
import { normalizedDepthShare, type SquadPlayerInput } from "./squad.js";
import { pearson, summarizeDistribution, type Distribution } from "./stats.js";
import { isFinishedInstant, seasonKey, type FeatureFixture, type FeaturePlayer, type FeatureSnapshot } from "./types.js";

export type { FeaturePolicy };

export interface MatchFeatureRow {
  matchId: string;
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  homeTeamId: string;
  awayTeamId: string;
  predictionCutoff: string;
  selectedSnapshotCutoff: string | null;
  snapshotAgeDays: number | null;
  snapshotAgeMeaning: "REQUESTED_CUTOFF_TO_PREDICTION_CUTOFF" | "OBSERVATION_TIME_TO_PREDICTION_CUTOFF" | null;
  sourceDatasetVersion: string;
  researchContentChecksum: string;
  sourceChecksums: string[];
  featurePolicy: FeaturePolicy;
  eligibilityStatus: "EXCLUDED" | "EXPLORATORY_FEATURES_PRESENT" | "STRICT_VERIFIED";
  exploratoryOnly: boolean;
  trainingEligible: false;
  productionEligible: false;
  historicalMembershipVerified: boolean;
  modelTrainingAuthorized: false;
  requestedCutoffIsPublicationTime: false;
  homeSquadCoverageComplete: boolean;
  awaySquadCoverageComplete: boolean;
  homeTeamMapped: boolean;
  awayTeamMapped: boolean;
  homePlayersIncluded: number | null;
  awayPlayersIncluded: number | null;
  homeTop3PlayersIncluded: number | null;
  awayTop3PlayersIncluded: number | null;
  homePrimaryReason: string | null;
  awayPrimaryReason: string | null;
  features: Record<string, number | null>;
  reasons: Record<string, string | null>;
}

export interface PartialSquadAggregate {
  matchId: string;
  competitionKey: string;
  seasonName: string;
  teamId: string;
  side: "home" | "away";
  featurePolicy: "EXPLORATORY_RECONSTRUCTED";
  notACompleteSquad: true;
  withheldReason: string;
  playersIncluded: number;
  values: Record<SquadFeatureId, number | null>;
  reasons: Record<SquadFeatureId, string | null>;
  exploratoryOnly: true;
  trainingEligible: false;
  productionEligible: false;
  historicalMembershipVerified: false;
}

export interface FeatureMatrixResult {
  exploratory: MatchFeatureRow[];
  strict: MatchFeatureRow[];
  partialSquadAggregates: PartialSquadAggregate[];
  finishedFixtures: number;
  fixturesExcludedFromMatrix: number;
  identity: IdentityReport;
  lastMatchAt: LastMatchAudit;
  coverage: CoverageReport;
  quality: QualityReport;
  normalizedDepth: NormalizedDepthReport;
}

export interface IdentityReport {
  resolvedProviderTeamIds: string[];
  unresolvedProviderTeamIds: string[];
  ambiguousProviderTeamIds: string[];
  providerTeamIdsNotInSeason: string[];
  nameSimilarityUsed: false;
  currentSeasonMembershipUsedToRepairHistory: false;
  resolvedMappingIsVerifiedHistoricalMembership: false;
  playersExcludedUnit: "player-snapshot rows";
  playersExcluded: {
    unresolvedClubIdentifier: number;
    multiClubContribution: number;
    unresolvedTeamIdentity: number;
    ambiguousTeamIdentity: number;
    teamNotInSeason: number;
    duplicatePlayerIdentity: number;
  };
  unresolvedClubIdLaterObservedPlayers: number;
  multiClubPlayers: number;
  teamsWithoutSufficientCoverage: Array<{ teamId: string; seasonName: string; matches: number; primaryReason: string }>;
}

export interface LastMatchAudit {
  playerSnapshotRows: number;
  missingLastMatchAtWithZeroAppearances: number;
  missingLastMatchAtWithPositiveAppearances: number;
  missingLastMatchAtWithNullAppearances: number;
  timestampsFabricated: 0;
}

interface PreparedTeam {
  assigned: SquadPlayerInput[];
  multiClubWithheld: number;
  mappedPlayers: number;
  membershipVerified: boolean;
}

interface PreparedSnapshot {
  snapshot: FeatureSnapshot;
  populationComplete: boolean;
  duplicatePlayerIds: boolean;
  snapshotHasAmbiguousTeamIdentity: boolean;
  snapshotHasUnresolvedTeamIdentity: boolean;
  snapshotHasTeamNotInSeason: boolean;
  snapshotHasUnresolvedMembership: boolean;
  byTeam: Map<string, PreparedTeam>;
}

export function buildFeatureMatrix(input: {
  fixtures: readonly FeatureFixture[];
  snapshots: readonly FeatureSnapshot[];
  mappings: readonly ProviderTeamMapping[];
  seasonTeamIds: ReadonlyMap<string, readonly string[]>;
  datasetVersion: string;
  researchContentChecksum: string;
  cutoffHours: number;
  depthMinutes: number;
}): FeatureMatrixResult {
  const finished = input.fixtures.filter(isFinishedInstant);
  const mappingIndex = indexMappings(input.mappings);
  const multiClub = multiClubPlayerKeys(input.snapshots);
  const laterObserved = unresolvedLaterObserved(input.snapshots);
  const prepared = input.snapshots.map((snapshot) => prepareSnapshot(snapshot, mappingIndex, input.seasonTeamIds, multiClub));
  const bySeason = new Map<string, PreparedSnapshot[]>();
  for (const snapshot of prepared) {
    const key = seasonKey(snapshot.snapshot.competitionKey, snapshot.snapshot.seasonName);
    const existing = bySeason.get(key) ?? [];
    existing.push(snapshot);
    bySeason.set(key, existing);
  }
  const elapsed = elapsedKickoffs(finished);
  const exploratory: MatchFeatureRow[] = [];
  const strict: MatchFeatureRow[] = [];
  const partials: PartialSquadAggregate[] = [];
  const normalizedDepthValues: Array<number | null> = [];
  for (const fixture of finished) {
    const predictionCutoff = predictionCutoffIso(fixture.kickoffTime, input.cutoffHours);
    const candidates = (bySeason.get(seasonKey(fixture.competitionKey, fixture.seasonName)) ?? []).filter((snapshot) => snapshot.snapshot.selectionInstant);
    const selectedInstant = selectSnapshot(
      candidates.map((snapshot) => snapshot.snapshot.selectionInstant as string),
      predictionCutoff,
    );
    const selected = selectedInstant ? candidates.find((snapshot) => snapshot.snapshot.selectionInstant === selectedInstant) ?? null : null;
    const shared = {
      fixture,
      predictionCutoff,
      selected,
      datasetVersion: input.datasetVersion,
      researchContentChecksum: input.researchContentChecksum,
      depthMinutes: input.depthMinutes,
      elapsed,
    };
    const exploratoryRow = buildRow({ ...shared, policy: "EXPLORATORY_RECONSTRUCTED" });
    const strictRow = buildRow({ ...shared, policy: "STRICT_VERIFIED" });
    exploratory.push(exploratoryRow.row);
    strict.push(strictRow.row);
    partials.push(...exploratoryRow.partials);
    if (selected && exploratoryRow.homeDepth !== null) {
      normalizedDepthValues.push(exploratoryRow.homeDepth);
    }
    if (selected && exploratoryRow.awayDepth !== null) {
      normalizedDepthValues.push(exploratoryRow.awayDepth);
    }
  }
  const identity = identityReport(prepared, mappingIndex, multiClub, laterObserved, exploratory);
  return {
    exploratory,
    strict,
    partialSquadAggregates: partials,
    finishedFixtures: finished.length,
    fixturesExcludedFromMatrix: input.fixtures.length - finished.length,
    identity,
    lastMatchAt: lastMatchAudit(input.snapshots),
    coverage: buildCoverage(exploratory, strict),
    quality: buildQuality(exploratory, identity),
    normalizedDepth: {
      includedInFeatureMatrix: false,
      formula: "Count of players with minutesPlayed >= elapsedCompletedFixtures * 90 * 0.5, divided by players with minutesPlayed > 0.",
      assumptions: [
        "Elapsed completed fixtures are finished matches with an instant kickoff in the same competition and season whose kickoff is strictly before the prediction cutoff.",
        "Each completed fixture is treated as 90 minutes. Extra time is not added.",
        "The threshold is half of that cumulative time, so a player who played about half the available matches can count as depth.",
        "The denominator is players with positive minutes on the accepted squad, not the club's registered squad size.",
        "A team with no completed fixture before the cutoff, or with no player above zero minutes, is null.",
        "This diagnostic uses the same accepted squad as the exploratory features. It is not a column in the feature matrix.",
      ],
      distribution: summarizeDistribution(normalizedDepthValues),
    },
  };
}

function buildRow(input: {
  policy: FeaturePolicy;
  fixture: FeatureFixture;
  predictionCutoff: string;
  selected: PreparedSnapshot | null;
  datasetVersion: string;
  researchContentChecksum: string;
  depthMinutes: number;
  elapsed: ReadonlyMap<string, readonly number[]>;
}): { row: MatchFeatureRow; partials: PartialSquadAggregate[]; homeDepth: number | null; awayDepth: number | null } {
  const features: Record<string, number | null> = {};
  const reasons: Record<string, string | null> = {};
  const snapshot = input.selected?.snapshot ?? null;
  const age =
    snapshot?.selectionInstant && input.predictionCutoff
      ? ageDays(parseInstant(snapshot.selectionInstant), parseInstant(input.predictionCutoff))
      : null;
  const temporal = snapshot
    ? strictTemporalFailure({
        provenance: snapshot.snapshotProvenance,
        publishedAt: snapshot.publishedAt,
        firstObservedAt: snapshot.firstObservedAt,
        asOf: snapshot.asOf,
        predictionCutoff: input.predictionCutoff,
      })
    : "MISSING_SNAPSHOT";
  const home = evaluateSide(input, "home", temporal);
  const away = evaluateSide(input, "away", temporal);
  writeSide(features, reasons, "home", home.evaluation);
  writeSide(features, reasons, "away", away.evaluation);
  for (const feature of SQUAD_FEATURE_IDS) {
    const name = matchFeatureName("diff", feature);
    const left = features[matchFeatureName("home", feature)];
    const right = features[matchFeatureName("away", feature)];
    if (left === null || right === null || left === undefined || right === undefined) {
      features[name] = null;
      reasons[name] = left == null && right == null ? "BOTH_SIDES_MISSING" : left == null ? "HOME_SIDE_MISSING" : "AWAY_SIDE_MISSING";
    } else {
      features[name] = left - right;
      reasons[name] = null;
    }
  }
  const allPresent = MATCH_FEATURE_NAMES.every((name) => features[name] !== null);
  const partials: PartialSquadAggregate[] = [];
  if (input.policy === "EXPLORATORY_RECONSTRUCTED" && snapshot) {
    pushPartial(partials, input.fixture, "home", home);
    pushPartial(partials, input.fixture, "away", away);
  }
  const homeDepth = depthDiagnostic(input, "home", home.evaluation);
  const awayDepth = depthDiagnostic(input, "away", away.evaluation);
  return {
    homeDepth,
    awayDepth,
    partials,
    row: {
      matchId: input.fixture.matchId,
      competitionKey: input.fixture.competitionKey,
      competitionName: input.fixture.competitionName,
      seasonName: input.fixture.seasonName,
      homeTeamId: input.fixture.homeTeamId,
      awayTeamId: input.fixture.awayTeamId,
      predictionCutoff: input.predictionCutoff,
      selectedSnapshotCutoff: snapshot?.requestedCutoff ?? null,
      snapshotAgeDays: age,
      snapshotAgeMeaning: snapshot ? (snapshot.snapshotProvenance === "RECONSTRUCTED_HISTORICAL_SNAPSHOT" ? "REQUESTED_CUTOFF_TO_PREDICTION_CUTOFF" : "OBSERVATION_TIME_TO_PREDICTION_CUTOFF") : null,
      sourceDatasetVersion: input.datasetVersion,
      researchContentChecksum: input.researchContentChecksum,
      sourceChecksums: [...(snapshot?.sourceChecksums ?? [])].sort(),
      featurePolicy: input.policy,
      eligibilityStatus: allPresent ? (input.policy === "STRICT_VERIFIED" ? "STRICT_VERIFIED" : "EXPLORATORY_FEATURES_PRESENT") : "EXCLUDED",
      exploratoryOnly: input.policy === "EXPLORATORY_RECONSTRUCTED",
      trainingEligible: false,
      productionEligible: false,
      historicalMembershipVerified: input.policy === "STRICT_VERIFIED" && home.evaluation.historicalMembershipVerified && away.evaluation.historicalMembershipVerified,
      modelTrainingAuthorized: false,
      requestedCutoffIsPublicationTime: false,
      homeSquadCoverageComplete: home.evaluation.coverageComplete,
      awaySquadCoverageComplete: away.evaluation.coverageComplete,
      homeTeamMapped: home.mapped,
      awayTeamMapped: away.mapped,
      homePlayersIncluded: home.evaluation.playersIncluded,
      awayPlayersIncluded: away.evaluation.playersIncluded,
      homeTop3PlayersIncluded: home.evaluation.top3PlayersIncluded,
      awayTop3PlayersIncluded: away.evaluation.top3PlayersIncluded,
      homePrimaryReason: home.evaluation.primaryReason ?? (snapshot ? null : "MISSING_SNAPSHOT"),
      awayPrimaryReason: away.evaluation.primaryReason ?? (snapshot ? null : "MISSING_SNAPSHOT"),
      features,
      reasons,
    },
  };
}

function evaluateSide(
  input: {
    policy: FeaturePolicy;
    fixture: FeatureFixture;
    selected: PreparedSnapshot | null;
    depthMinutes: number;
    temporalFailure?: string | null;
  },
  side: "home" | "away",
  temporalFailure: string | null,
): { evaluation: SquadEvaluation; mapped: boolean; teamId: string } {
  const teamId = side === "home" ? input.fixture.homeTeamId : input.fixture.awayTeamId;
  if (!input.selected || temporalFailure === "MISSING_SNAPSHOT") {
    return {
      teamId,
      mapped: false,
      evaluation: evaluateSquad({
        policy: input.policy,
        populationComplete: true,
        duplicatePlayerIds: false,
        snapshotHasAmbiguousTeamIdentity: false,
        snapshotHasUnresolvedTeamIdentity: false,
        snapshotHasTeamNotInSeason: false,
        snapshotHasUnresolvedMembership: false,
        multiClubWithheld: 0,
        players: [],
        depthMinutes: input.depthMinutes,
        temporalFailure: null,
        membershipVerified: false,
        clubSpecificStatisticsVerified: false,
        forcedReason: "MISSING_SNAPSHOT",
      }),
    };
  }
  const team = input.selected.byTeam.get(teamId) ?? { assigned: [], multiClubWithheld: 0, mappedPlayers: 0, membershipVerified: false };
  const evaluation = evaluateSquad({
    policy: input.policy,
    populationComplete: input.selected.populationComplete,
    duplicatePlayerIds: input.selected.duplicatePlayerIds,
    snapshotHasAmbiguousTeamIdentity: input.selected.snapshotHasAmbiguousTeamIdentity,
    snapshotHasUnresolvedTeamIdentity: input.selected.snapshotHasUnresolvedTeamIdentity,
    snapshotHasTeamNotInSeason: input.selected.snapshotHasTeamNotInSeason,
    snapshotHasUnresolvedMembership: input.selected.snapshotHasUnresolvedMembership,
    multiClubWithheld: team.multiClubWithheld,
    players: team.assigned,
    depthMinutes: input.depthMinutes,
    temporalFailure: input.policy === "STRICT_VERIFIED" ? temporalFailure : null,
    membershipVerified: team.membershipVerified,
    clubSpecificStatisticsVerified: input.selected.snapshot.clubSpecificStatisticsVerified,
  });
  return { teamId, mapped: team.mappedPlayers > 0, evaluation };
}

function writeSide(features: Record<string, number | null>, reasons: Record<string, string | null>, side: "home" | "away", evaluation: SquadEvaluation): void {
  for (const feature of SQUAD_FEATURE_IDS) {
    const name = matchFeatureName(side, feature);
    features[name] = evaluation.values[feature];
    reasons[name] = evaluation.reasons[feature];
  }
}

function pushPartial(partials: PartialSquadAggregate[], fixture: FeatureFixture, side: "home" | "away", evaluated: { evaluation: SquadEvaluation; teamId: string }): void {
  const partial = evaluated.evaluation.partial;
  if (!partial || !evaluated.evaluation.primaryReason) {
    return;
  }
  partials.push({
    matchId: fixture.matchId,
    competitionKey: fixture.competitionKey,
    seasonName: fixture.seasonName,
    teamId: evaluated.teamId,
    side,
    featurePolicy: "EXPLORATORY_RECONSTRUCTED",
    notACompleteSquad: true,
    withheldReason: evaluated.evaluation.primaryReason,
    playersIncluded: partial.playersIncluded,
    values: partial.values,
    reasons: partial.reasons,
    exploratoryOnly: true,
    trainingEligible: false,
    productionEligible: false,
    historicalMembershipVerified: false,
  });
}

function depthDiagnostic(
  input: { fixture: FeatureFixture; predictionCutoff: string; selected: PreparedSnapshot | null; elapsed: ReadonlyMap<string, readonly number[]> },
  side: "home" | "away",
  evaluation: SquadEvaluation,
): number | null {
  if (!evaluation.coverageComplete || !input.selected) {
    return null;
  }
  const teamId = side === "home" ? input.fixture.homeTeamId : input.fixture.awayTeamId;
  const team = input.selected.byTeam.get(teamId);
  if (!team) {
    return null;
  }
  const kickoffs = input.elapsed.get(`${seasonKey(input.fixture.competitionKey, input.fixture.seasonName)}|${teamId}`) ?? [];
  const cutoff = parseInstant(input.predictionCutoff);
  return normalizedDepthShare(team.assigned, countBefore(kickoffs, cutoff));
}

function prepareSnapshot(
  snapshot: FeatureSnapshot,
  mappings: ReadonlyMap<string, readonly string[]>,
  seasonTeamIds: ReadonlyMap<string, readonly string[]>,
  multiClub: ReadonlySet<string>,
): PreparedSnapshot {
  const seasonTeams = new Set(seasonTeamIds.get(seasonKey(snapshot.competitionKey, snapshot.seasonName)) ?? []);
  const seen = new Set<string>();
  let duplicatePlayerIds = false;
  let snapshotHasUnresolvedMembership = false;
  let snapshotHasAmbiguousTeamIdentity = false;
  let snapshotHasUnresolvedTeamIdentity = false;
  let snapshotHasTeamNotInSeason = false;
  const byTeam = new Map<string, PreparedTeam>();
  for (const player of snapshot.records) {
    if (seen.has(player.providerPlayerId)) {
      duplicatePlayerIds = true;
    }
    seen.add(player.providerPlayerId);
    if (player.membershipClassification !== "OBSERVED_CLUB_IDENTIFIER" || !player.providerTeamId) {
      snapshotHasUnresolvedMembership = true;
      continue;
    }
    const resolution = resolveIndexedTeam(player.providerTeamId, mappings, seasonTeams);
    if (resolution.status === "AMBIGUOUS") {
      snapshotHasAmbiguousTeamIdentity = true;
      continue;
    }
    if (resolution.status === "UNRESOLVED") {
      snapshotHasUnresolvedTeamIdentity = true;
      continue;
    }
    if (resolution.status === "NOT_IN_SEASON" || !resolution.teamId) {
      snapshotHasTeamNotInSeason = true;
      continue;
    }
    const team = byTeam.get(resolution.teamId) ?? { assigned: [], multiClubWithheld: 0, mappedPlayers: 0, membershipVerified: false };
    team.mappedPlayers += 1;
    const key = `${snapshot.competitionKey}|${snapshot.seasonName}|${player.providerPlayerId}`;
    if (player.suspectedClubChange || multiClub.has(key)) {
      team.multiClubWithheld += 1;
      byTeam.set(resolution.teamId, team);
      continue;
    }
    team.assigned.push({
      providerPlayerId: player.providerPlayerId,
      goals: player.goals,
      minutesPlayed: player.minutesPlayed,
      goalsInvalid: player.goalsInvalid,
      minutesInvalid: player.minutesInvalid,
    });
    byTeam.set(resolution.teamId, team);
  }
  for (const team of byTeam.values()) {
    const assignedVerified = team.assigned.every((player) => {
      const source = snapshot.records.find((record) => record.providerPlayerId === player.providerPlayerId);
      return source?.verifiedDatedMembership === true;
    });
    team.membershipVerified = snapshot.historicalMembershipVerified && assignedVerified && team.multiClubWithheld === 0 && !snapshotHasUnresolvedMembership;
  }
  return {
    snapshot,
    populationComplete: snapshot.populationClaim === "COMPLETE",
    duplicatePlayerIds,
    snapshotHasAmbiguousTeamIdentity,
    snapshotHasUnresolvedTeamIdentity,
    snapshotHasTeamNotInSeason,
    snapshotHasUnresolvedMembership,
    byTeam,
  };
}

function identityReport(
  prepared: readonly PreparedSnapshot[],
  mappings: ReadonlyMap<string, readonly string[]>,
  multiClub: ReadonlySet<string>,
  laterObserved: number,
  exploratory: readonly MatchFeatureRow[],
): IdentityReport {
  const resolved = new Set<string>();
  const unresolved = new Set<string>();
  const ambiguous = new Set<string>();
  const notInSeason = new Set<string>();
  const excluded = {
    unresolvedClubIdentifier: 0,
    multiClubContribution: 0,
    unresolvedTeamIdentity: 0,
    ambiguousTeamIdentity: 0,
    teamNotInSeason: 0,
    duplicatePlayerIdentity: 0,
  };
  for (const item of prepared) {
    const seasonTeams = new Set<string>();
    for (const teamId of item.byTeam.keys()) {
      seasonTeams.add(teamId);
    }
    const seen = new Set<string>();
    for (const player of item.snapshot.records) {
      if (seen.has(player.providerPlayerId)) {
        excluded.duplicatePlayerIdentity += 1;
      }
      seen.add(player.providerPlayerId);
      if (player.membershipClassification !== "OBSERVED_CLUB_IDENTIFIER" || !player.providerTeamId) {
        excluded.unresolvedClubIdentifier += 1;
        continue;
      }
      const teamIds = mappings.get(player.providerTeamId) ?? [];
      if (teamIds.length > 1) {
        excluded.ambiguousTeamIdentity += 1;
        ambiguous.add(player.providerTeamId);
        continue;
      }
      if (teamIds.length === 0) {
        excluded.unresolvedTeamIdentity += 1;
        unresolved.add(player.providerTeamId);
        continue;
      }
      const teamId = teamIds[0] ?? "";
      if (!item.byTeam.has(teamId)) {
        excluded.teamNotInSeason += 1;
        notInSeason.add(player.providerTeamId);
        continue;
      }
      resolved.add(player.providerTeamId);
      const playerKey = `${item.snapshot.competitionKey}|${item.snapshot.seasonName}|${player.providerPlayerId}`;
      if (player.suspectedClubChange || multiClub.has(playerKey)) {
        excluded.multiClubContribution += 1;
      }
    }
  }
  const coverageGap = new Map<string, { teamId: string; seasonName: string; matches: number; primaryReason: string }>();
  for (const row of exploratory) {
    noteGap(coverageGap, row, "home");
    noteGap(coverageGap, row, "away");
  }
  return {
    resolvedProviderTeamIds: [...resolved].sort(),
    unresolvedProviderTeamIds: [...unresolved].sort(),
    ambiguousProviderTeamIds: [...ambiguous].sort(),
    providerTeamIdsNotInSeason: [...notInSeason].sort(),
    nameSimilarityUsed: false,
    currentSeasonMembershipUsedToRepairHistory: false,
    resolvedMappingIsVerifiedHistoricalMembership: false,
    playersExcludedUnit: "player-snapshot rows",
    playersExcluded: excluded,
    unresolvedClubIdLaterObservedPlayers: laterObserved,
    multiClubPlayers: excluded.multiClubContribution,
    teamsWithoutSufficientCoverage: [...coverageGap.values()].sort((left, right) => right.matches - left.matches || left.teamId.localeCompare(right.teamId)),
  };
}

function noteGap(gaps: Map<string, { teamId: string; seasonName: string; matches: number; primaryReason: string }>, row: MatchFeatureRow, side: "home" | "away"): void {
  if (!row.selectedSnapshotCutoff) {
    return;
  }
  const complete = side === "home" ? row.homeSquadCoverageComplete : row.awaySquadCoverageComplete;
  const featuresPresent = SQUAD_FEATURE_IDS.every((feature) => row.features[matchFeatureName(side, feature)] !== null);
  if (complete && featuresPresent) {
    return;
  }
  const teamId = side === "home" ? row.homeTeamId : row.awayTeamId;
  const reason = (side === "home" ? row.homePrimaryReason : row.awayPrimaryReason) ?? firstFeatureReason(row, side) ?? "INSUFFICIENT_COVERAGE";
  const key = `${row.seasonName}|${teamId}|${reason}`;
  const existing = gaps.get(key);
  if (existing) {
    existing.matches += 1;
  } else {
    gaps.set(key, { teamId, seasonName: row.seasonName, matches: 1, primaryReason: reason });
  }
}

function firstFeatureReason(row: MatchFeatureRow, side: "home" | "away"): string | null {
  for (const feature of SQUAD_FEATURE_IDS) {
    const reason = row.reasons[matchFeatureName(side, feature)];
    if (reason) {
      return reason;
    }
  }
  return null;
}

function lastMatchAudit(snapshots: readonly FeatureSnapshot[]): LastMatchAudit {
  const audit: LastMatchAudit = {
    playerSnapshotRows: 0,
    missingLastMatchAtWithZeroAppearances: 0,
    missingLastMatchAtWithPositiveAppearances: 0,
    missingLastMatchAtWithNullAppearances: 0,
    timestampsFabricated: 0,
  };
  for (const snapshot of snapshots) {
    for (const player of snapshot.records) {
      audit.playerSnapshotRows += 1;
      if (player.lastMatchAt !== null) {
        continue;
      }
      if (player.appearances === 0) {
        audit.missingLastMatchAtWithZeroAppearances += 1;
      } else if (player.appearances !== null && player.appearances > 0) {
        audit.missingLastMatchAtWithPositiveAppearances += 1;
      } else {
        audit.missingLastMatchAtWithNullAppearances += 1;
      }
    }
  }
  return audit;
}

function multiClubPlayerKeys(snapshots: readonly FeatureSnapshot[]): Set<string> {
  const clubs = new Map<string, Set<string>>();
  const suspected = new Set<string>();
  for (const snapshot of snapshots) {
    for (const player of snapshot.records) {
      const key = `${snapshot.competitionKey}|${snapshot.seasonName}|${player.providerPlayerId}`;
      if (player.suspectedClubChange) {
        suspected.add(key);
      }
      if (!player.rawClubTeamId || player.rawClubTeamId === "0") {
        continue;
      }
      const existing = clubs.get(key) ?? new Set<string>();
      existing.add(player.rawClubTeamId);
      clubs.set(key, existing);
    }
  }
  for (const [key, values] of clubs) {
    if (values.size > 1) {
      suspected.add(key);
    }
  }
  return suspected;
}

function unresolvedLaterObserved(snapshots: readonly FeatureSnapshot[]): number {
  const byPlayer = new Map<string, Set<string>>();
  for (const snapshot of snapshots) {
    for (const player of snapshot.records) {
      const key = `${snapshot.competitionKey}|${snapshot.seasonName}|${player.providerPlayerId}`;
      const existing = byPlayer.get(key) ?? new Set<string>();
      if (player.rawClubTeamId) {
        existing.add(player.rawClubTeamId);
      }
      byPlayer.set(key, existing);
    }
  }
  let count = 0;
  for (const values of byPlayer.values()) {
    if (values.has("0") && [...values].some((value) => value !== "0")) {
      count += 1;
    }
  }
  return count;
}

export interface CoverageThreshold {
  thresholdDays: number | null;
  label: string;
  matches: number;
  precedingHistoricalSnapshot: number;
  sufficientlyFreshSnapshot: number;
  bothTeamsMapped: number;
  allHomeFeaturesNonNull: number;
  allAwayFeaturesNonNull: number;
  allDifferenceFeaturesNonNull: number;
  strictVerified: number;
  exploratoryFeaturesOnly: number;
  perFeatureNonNull: Record<string, number>;
}

export interface CoverageReport {
  note: string;
  thresholds: CoverageThreshold[];
}

function buildCoverage(exploratory: readonly MatchFeatureRow[], strict: readonly MatchFeatureRow[]): CoverageReport {
  const strictByMatch = new Map(strict.map((row) => [row.matchId, row]));
  return {
    note: "A preceding snapshot is not usable feature coverage. Freshness is applied here and is not baked into the stored unlimited-age matrix. Strict and exploratory counts are separate.",
    thresholds: FRESHNESS_THRESHOLDS_DAYS.map((threshold) => summarizeThreshold(threshold, exploratory, strictByMatch)),
  };
}

function summarizeThreshold(threshold: number | null, exploratory: readonly MatchFeatureRow[], strictByMatch: ReadonlyMap<string, MatchFeatureRow>): CoverageThreshold {
  const perFeature: Record<string, number> = {};
  for (const name of MATCH_FEATURE_NAMES) {
    perFeature[name] = 0;
  }
  let preceding = 0;
  let fresh = 0;
  let mapped = 0;
  let home = 0;
  let away = 0;
  let diff = 0;
  let strictPass = 0;
  let exploratoryOnly = 0;
  for (const row of exploratory) {
    const hasSnapshot = row.selectedSnapshotCutoff !== null;
    if (hasSnapshot) {
      preceding += 1;
    }
    const isFresh = hasSnapshot && (threshold === null || (row.snapshotAgeDays !== null && row.snapshotAgeDays <= threshold));
    if (isFresh) {
      fresh += 1;
    }
    if (isFresh && row.homeTeamMapped && row.awayTeamMapped) {
      mapped += 1;
    }
    const homeOk = isFresh && sideComplete(row, "home");
    const awayOk = isFresh && sideComplete(row, "away");
    const diffOk = isFresh && sideComplete(row, "diff");
    if (homeOk) {
      home += 1;
    }
    if (awayOk) {
      away += 1;
    }
    if (diffOk) {
      diff += 1;
    }
    if (isFresh) {
      for (const name of MATCH_FEATURE_NAMES) {
        if (row.features[name] !== null) {
          perFeature[name] = (perFeature[name] ?? 0) + 1;
        }
      }
    }
    const strictRow = strictByMatch.get(row.matchId);
    const strictOk = isFresh && strictRow ? sideComplete(strictRow, "home") && sideComplete(strictRow, "away") && sideComplete(strictRow, "diff") : false;
    if (strictOk) {
      strictPass += 1;
    }
    if (homeOk && awayOk && diffOk && !strictOk) {
      exploratoryOnly += 1;
    }
  }
  return {
    thresholdDays: threshold,
    label: threshold === null ? "UNLIMITED" : `${threshold}_DAYS`,
    matches: exploratory.length,
    precedingHistoricalSnapshot: preceding,
    sufficientlyFreshSnapshot: fresh,
    bothTeamsMapped: mapped,
    allHomeFeaturesNonNull: home,
    allAwayFeaturesNonNull: away,
    allDifferenceFeaturesNonNull: diff,
    strictVerified: strictPass,
    exploratoryFeaturesOnly: exploratoryOnly,
    perFeatureNonNull: perFeature,
  };
}

function sideComplete(row: MatchFeatureRow, side: "home" | "away" | "diff"): boolean {
  return SQUAD_FEATURE_IDS.every((feature) => row.features[matchFeatureName(side, feature)] !== null);
}

export interface QualityReport {
  matrix: "EXPLORATORY_RECONSTRUCTED_UNLIMITED_AGE";
  predictivePerformanceClaimed: false;
  featureSelectionTunedOnHoldout: false;
  holdoutSeasonsExcludedFromCorrelation: readonly string[];
  features: Record<string, Distribution>;
  coverageBySeason: Array<{ competitionKey: string; seasonName: string; matches: number; precedingSnapshot: number; allEighteenFeaturesNonNull: number }>;
  coverageBySnapshotAge: Array<{ bucket: string; matches: number; allEighteenFeaturesNonNull: number }>;
  coverageByTeam: Array<{ teamId: string; seasonName: string; matches: number; precedingSnapshot: number; allSideFeaturesNonNull: number }>;
  teamsWithNoPrecedingSnapshot: number;
  membershipExclusions: IdentityReport["playersExcluded"];
  potentiallyRedundantPlayerFeatures: Array<{ left: string; right: string; pearson: number; rows: number }>;
  teamFeatureCorrelations: "Computed separately from the existing pre-match parquet. They are descriptive and do not authorize a model.";
}

function buildQuality(exploratory: readonly MatchFeatureRow[], identity: IdentityReport): QualityReport {
  const features: Record<string, Distribution> = {};
  for (const name of MATCH_FEATURE_NAMES) {
    features[name] = summarizeDistribution(exploratory.map((row) => row.features[name] ?? null));
  }
  const bySeason = new Map<string, { competitionKey: string; seasonName: string; matches: number; precedingSnapshot: number; allEighteenFeaturesNonNull: number }>();
  const byAge = new Map<string, { matches: number; allEighteenFeaturesNonNull: number }>();
  const byTeam = new Map<string, { teamId: string; seasonName: string; matches: number; precedingSnapshot: number; allSideFeaturesNonNull: number }>();
  const comparable = exploratory.filter((row) => !HOLDOUT_SEASONS_EXCLUDED_FROM_CORRELATION.includes(row.seasonName as (typeof HOLDOUT_SEASONS_EXCLUDED_FROM_CORRELATION)[number]));
  for (const row of exploratory) {
    const seasonKey = `${row.competitionKey}|${row.seasonName}`;
    const season = bySeason.get(seasonKey) ?? { competitionKey: row.competitionKey, seasonName: row.seasonName, matches: 0, precedingSnapshot: 0, allEighteenFeaturesNonNull: 0 };
    season.matches += 1;
    if (row.selectedSnapshotCutoff) {
      season.precedingSnapshot += 1;
    }
    const complete = row.eligibilityStatus === "EXPLORATORY_FEATURES_PRESENT";
    if (complete) {
      season.allEighteenFeaturesNonNull += 1;
    }
    bySeason.set(seasonKey, season);
    if (row.snapshotAgeDays !== null) {
      const bucket = ageBucket(row.snapshotAgeDays);
      const age = byAge.get(bucket) ?? { matches: 0, allEighteenFeaturesNonNull: 0 };
      age.matches += 1;
      if (complete) {
        age.allEighteenFeaturesNonNull += 1;
      }
      byAge.set(bucket, age);
    }
    noteTeam(byTeam, row, "home");
    noteTeam(byTeam, row, "away");
  }
  const teamsWithSnapshot = new Set([...byTeam.values()].filter((team) => team.precedingSnapshot > 0).map((team) => `${team.seasonName}|${team.teamId}`));
  const teamsWithNoPrecedingSnapshot = new Set([...byTeam.values()].filter((team) => team.precedingSnapshot === 0).map((team) => `${team.seasonName}|${team.teamId}`)).size;
  void teamsWithSnapshot;
  return {
    matrix: "EXPLORATORY_RECONSTRUCTED_UNLIMITED_AGE",
    predictivePerformanceClaimed: false,
    featureSelectionTunedOnHoldout: false,
    holdoutSeasonsExcludedFromCorrelation: HOLDOUT_SEASONS_EXCLUDED_FROM_CORRELATION,
    features,
    coverageBySeason: [...bySeason.values()].sort((left, right) => left.competitionKey.localeCompare(right.competitionKey) || left.seasonName.localeCompare(right.seasonName)),
    coverageBySnapshotAge: ["0-7", "8-14", "15-30", "31-60", "over-60"].map((bucket) => ({ bucket, ...(byAge.get(bucket) ?? { matches: 0, allEighteenFeaturesNonNull: 0 }) })),
    coverageByTeam: [...byTeam.values()].filter((team) => team.precedingSnapshot > 0).sort((left, right) => left.seasonName.localeCompare(right.seasonName) || left.teamId.localeCompare(right.teamId)),
    teamsWithNoPrecedingSnapshot,
    membershipExclusions: identity.playersExcluded,
    potentiallyRedundantPlayerFeatures: redundantPairs(comparable),
    teamFeatureCorrelations: "Computed separately from the existing pre-match parquet. They are descriptive and do not authorize a model.",
  };
}

function noteTeam(teams: Map<string, { teamId: string; seasonName: string; matches: number; precedingSnapshot: number; allSideFeaturesNonNull: number }>, row: MatchFeatureRow, side: "home" | "away"): void {
  const teamId = side === "home" ? row.homeTeamId : row.awayTeamId;
  const key = `${row.seasonName}|${teamId}`;
  const existing = teams.get(key) ?? { teamId, seasonName: row.seasonName, matches: 0, precedingSnapshot: 0, allSideFeaturesNonNull: 0 };
  existing.matches += 1;
  if (row.selectedSnapshotCutoff) {
    existing.precedingSnapshot += 1;
  }
  if (sideComplete(row, side)) {
    existing.allSideFeaturesNonNull += 1;
  }
  teams.set(key, existing);
}

function redundantPairs(rows: readonly MatchFeatureRow[]): Array<{ left: string; right: string; pearson: number; rows: number }> {
  const found: Array<{ left: string; right: string; pearson: number; rows: number }> = [];
  for (let leftIndex = 0; leftIndex < MATCH_FEATURE_NAMES.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < MATCH_FEATURE_NAMES.length; rightIndex += 1) {
      const leftName = MATCH_FEATURE_NAMES[leftIndex] ?? "";
      const rightName = MATCH_FEATURE_NAMES[rightIndex] ?? "";
      const xs: number[] = [];
      const ys: number[] = [];
      for (const row of rows) {
        const left = row.features[leftName];
        const right = row.features[rightName];
        if (left === null || right === null || left === undefined || right === undefined) {
          continue;
        }
        xs.push(left);
        ys.push(right);
      }
      const correlation = pearson(xs, ys);
      if (correlation !== null && xs.length >= 30 && Math.abs(correlation) >= 0.9) {
        found.push({ left: leftName, right: rightName, pearson: correlation, rows: xs.length });
      }
    }
  }
  return found.sort((left, right) => Math.abs(right.pearson) - Math.abs(left.pearson));
}

function ageBucket(age: number): string {
  if (age <= 7) {
    return "0-7";
  }
  if (age <= 14) {
    return "8-14";
  }
  if (age <= 30) {
    return "15-30";
  }
  if (age <= 60) {
    return "31-60";
  }
  return "over-60";
}

function elapsedKickoffs(fixtures: readonly FeatureFixture[]): Map<string, number[]> {
  const elapsed = new Map<string, number[]>();
  for (const fixture of fixtures) {
    const kickoff = parseInstant(fixture.kickoffTime);
    pushKickoff(elapsed, `${seasonKey(fixture.competitionKey, fixture.seasonName)}|${fixture.homeTeamId}`, kickoff);
    pushKickoff(elapsed, `${seasonKey(fixture.competitionKey, fixture.seasonName)}|${fixture.awayTeamId}`, kickoff);
  }
  for (const times of elapsed.values()) {
    times.sort((left, right) => left - right);
  }
  return elapsed;
}

function pushKickoff(elapsed: Map<string, number[]>, key: string, kickoff: number): void {
  const existing = elapsed.get(key);
  if (existing) {
    existing.push(kickoff);
  } else {
    elapsed.set(key, [kickoff]);
  }
}

function countBefore(sorted: readonly number[], cutoff: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((sorted[mid] ?? 0) < cutoff) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

export interface NormalizedDepthReport {
  includedInFeatureMatrix: false;
  formula: string;
  assumptions: string[];
  distribution: Distribution;
}

export function flattenFeatureRow(row: MatchFeatureRow): Record<string, unknown> {
  const { features, reasons, ...rest } = row;
  const flat: Record<string, unknown> = { ...rest };
  for (const name of MATCH_FEATURE_NAMES) {
    flat[name] = features[name] ?? null;
    flat[`${name}_reason`] = reasons[name] ?? null;
  }
  return flat;
}
