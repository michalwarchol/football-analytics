import type { PrismaClient } from "@football-analytics/database";
import { UNVERIFIED_PLAYER_FIELDS } from "./fields.js";

export type StatisticGroup = "BASE" | "INCLUDE_STATS" | "UNVERIFIED";
export type StatisticValueKind = "integer" | "decimal" | "timestamp";
export type FieldAvailability = "NOT_IMPORTED" | "STORED" | "PARTIALLY_STORED" | "PRESENT_ALL_NULL" | "UNAVAILABLE" | "UNVERIFIED";
export type FieldVerification = "NOT_CHECKED" | "EMPIRICALLY_PRESENT" | "EMPIRICALLY_ABSENT" | "NOT_MAPPED";
export type CheckpointStatus = "PENDING" | "RUNNING" | "PARTIAL" | "COMPLETED" | "FAILED";

interface MeasuredField {
  id: string;
  label: string;
  column: string;
  providerField: string | null;
  group: StatisticGroup;
  kind: StatisticValueKind;
  unverifiedReason: string | null;
}

const UNVERIFIED_REASON = new Map<string, string>(UNVERIFIED_PLAYER_FIELDS.map((field) => [field.providerField, field.reason]));

/** Normalized player-season columns. Base fields come from the league-players row. INCLUDE_STATS fields require detailed statistics. */
export const MEASURED_STATISTIC_FIELDS: MeasuredField[] = [
  field("appearances", "Appearances", "appearances", "appearances_overall", "BASE", "integer"),
  field("minutesPlayed", "Minutes played", "minutesPlayed", "minutes_played_overall", "BASE", "integer"),
  field("minutesHome", "Minutes played at home", "minutesHome", "minutes_played_home", "BASE", "integer"),
  field("minutesAway", "Minutes played away", "minutesAway", "minutes_played_away", "BASE", "integer"),
  field("goals", "Goals", "goals", "goals_overall", "BASE", "integer"),
  field("assists", "Assists", "assists", "assists_overall", "BASE", "integer"),
  field("yellowCards", "Yellow cards", "yellowCards", "yellow_cards_overall", "BASE", "integer"),
  field("redCards", "Red cards", "redCards", "red_cards_overall", "BASE", "integer"),
  field("cleanSheets", "Clean sheets", "cleanSheets", "clean_sheets_overall", "BASE", "integer"),
  field("goalsConceded", "Goals conceded", "goalsConceded", "conceded_overall", "BASE", "integer"),
  field("lastMatchAt", "Last match time", "lastMatchAt", "last_match_timestamp", "BASE", "timestamp"),
  field("starts", "Starts", "starts", "detailed.games_started", "INCLUDE_STATS", "integer"),
  field("substitutionsOn", "Substitutions on", "substitutionsOn", "detailed.games_subbed_in", "INCLUDE_STATS", "integer"),
  field("substitutionsOff", "Substitutions off", "substitutionsOff", "detailed.games_subbed_out", "INCLUDE_STATS", "integer"),
  field("keyPasses", "Key passes", "keyPasses", "detailed.key_passes_total_overall", "INCLUDE_STATS", "integer"),
  field("tackles", "Tackles", "tackles", "detailed.tackles_total_overall", "INCLUDE_STATS", "integer"),
  field("blocks", "Blocks", "blocks", "detailed.blocks_total_overall", "INCLUDE_STATS", "integer"),
  field("clearances", "Clearances", "clearances", "detailed.clearances_total_overall", "INCLUDE_STATS", "integer"),
  field("saves", "Goalkeeper saves", "saves", "detailed.saves_total_overall", "INCLUDE_STATS", "integer"),
  field("expectedAssists", "Expected assists", "expectedAssists", "detailed.xa_total_overall", "INCLUDE_STATS", "decimal"),
  field("expectedGoals", "Expected goals", "expectedGoals", "detailed.xg_total_overall", "UNVERIFIED", "decimal"),
  field("shots", "Shots", "shots", null, "UNVERIFIED", "integer"),
  field("shotsOnTarget", "Shots on target", "shotsOnTarget", null, "UNVERIFIED", "integer"),
  field("interceptions", "Interceptions", "interceptions", "detailed.interceptions_total_overall", "UNVERIFIED", "integer"),
  field("savePercentage", "Save percentage", "savePercentage", "detailed.save_percentage_overall", "UNVERIFIED", "decimal"),
  field("goalsPrevented", "Goals prevented", "goalsPrevented", "goals_prevented", "UNVERIFIED", "decimal"),
];

export interface StatisticFieldReport {
  id: string;
  label: string;
  group: StatisticGroup;
  column: string;
  providerField: string | null;
  providerFieldMapping: "mapped" | "not_mapped";
  totalPlayerSeasonRecords: number;
  nonNullCount: number;
  nullCount: number;
  completenessPercent: number | null;
  zeroCount: number | null;
  zeroTreatedAsMissing: false;
  minimum: number | string | null;
  maximum: number | string | null;
  mean: number | null;
  meanApplicable: boolean;
  availability: FieldAvailability;
  verification: FieldVerification;
  providerKeyCount: number | null;
  note: string;
}

export interface StatisticFieldSection {
  totalPlayerSeasonRecords: number;
  storedPayloads: number;
  storedPayloadsWithDetailedObject: number;
  includeStatsRequestedObservations: number;
  zeroTreatedAsMissing: false;
  substitutionFields: ["substitutionsOn", "substitutionsOff"];
  summary: string;
  base: StatisticFieldReport[];
  includeStats: StatisticFieldReport[];
  unverified: StatisticFieldReport[];
  fields: StatisticFieldReport[];
}

export interface MembershipKindCount {
  membershipKind: string;
  resolutionStatus: string;
  count: number;
}

export interface MembershipDiagnostics {
  storedPlayers: number;
  uniquePlayers: number;
  playersWithMembershipRecords: number;
  membershipRecords: number;
  clubsWithMappedMemberships: number;
  clubsWithMappedMembershipsDefinition: string;
  mappedMembershipRecords: number;
  uniqueMappedExternalClubs: number;
  playersWithMultipleClubMemberships: number;
  extraMembershipRows: number;
  unresolvedMemberships: number;
  ambiguousMemberships: number;
  playersWithNoMappedClub: number;
  membershipKinds: MembershipKindCount[];
  explanation: string;
}

export interface StoredAttempt {
  id: string;
  status: CheckpointStatus;
  startedAt: Date;
  completedAt: Date | null;
  pagesFetched: number;
  recordsPersisted: number;
  errorMessage: string | null;
}

export interface StoredCheckpoint {
  id: string;
  competitionName: string;
  competitionCountry: string;
  competitionExternalId: string;
  seasonName: string;
  seasonExternalId: string;
  category: "PLAYER_STATISTICS" | "MATCH_LINEUPS";
  configFingerprint: string;
  status: CheckpointStatus;
  pagesCompleted: number;
  pagesExpected: number | null;
  recordsPersisted: number;
  providerTotalResults: number | null;
  attemptCount: number;
  lastError: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  updatedAt: Date;
  createdAt: Date;
  attempts: StoredAttempt[];
}

export interface ClassifiedCheckpoint {
  role: "EFFECTIVE" | "PREVIOUS_CONFIGURATION";
  interpretation: "SINGLE" | "HISTORICAL_CONFIGURATION" | "DUPLICATE_ACTIVE";
  id: string;
  competitionName: string;
  competitionCountry: string;
  competitionExternalId: string;
  seasonName: string;
  seasonExternalId: string;
  category: "PLAYER_STATISTICS" | "MATCH_LINEUPS";
  configFingerprint: string;
  status: CheckpointStatus;
  paginationComplete: boolean;
  pagesCompleted: number;
  pagesExpected: number | null;
  recordsPersisted: number;
  recordsPersistedScope: "LAST_ATTEMPT";
  providerTotalResults: number | null;
  attemptCount: number;
  lastError: string | null;
  startedAt: string | null;
  completedAt: string | null;
  updatedAt: string;
  createdAt: string;
  historyNote: string;
  attempts: Array<{
    id: string;
    status: CheckpointStatus;
    startedAt: string;
    completedAt: string | null;
    pagesFetched: number;
    recordsPersisted: number;
    errorMessage: string | null;
  }>;
}

export interface CheckpointReport {
  duplicateActiveCheckpoints: boolean;
  effective: ClassifiedCheckpoint[];
  previousAttempts: ClassifiedCheckpoint[];
}

export interface StoredSeasonStatistics {
  league: string;
  country: string;
  season: string;
  records: number;
  provenances: Record<string, number>;
  verifiedHistoricalSnapshots: number;
  currentObservations: number;
}

export interface PlayerHealthReport {
  provider: "footystats";
  providerRequests: 0;
  database: "available" | "unavailable";
  imported: boolean;
  players: number;
  mappedPlayers: number;
  unresolvedMemberships: number;
  ambiguousNameCandidates: number;
  memberships: number;
  seasonStatistics: number;
  snapshotsByProvenance: Record<string, number>;
  observations: number;
  lineupAppearances: number;
  latestFirstObservedAt: string | null;
  checkpoints: CheckpointReport;
  inspection: MembershipDiagnostics & {
    unresolvedIdentities: number;
    safeHistoricalSnapshots: number;
    seasonsWithStatistics: number;
  };
  statisticsFields: {
    overall: StatisticFieldSection;
    byLeagueSeason: Array<StatisticFieldSection & { league: string; country: string; season: string }>;
  };
  seasonsWithStoredStatistics: StoredSeasonStatistics[];
  lineupAppearancesBySeason: Array<{ league: string; country: string; season: string; appearances: number }>;
  historicalPointInTime: {
    verifiedHistoricalSnapshots: number;
    currentObservations: number;
    reconstructedHistoricalSnapshots: number;
    unknownProvenance: number;
    currentObservationIsVerifiedHistorical: false;
    readyForHistoricalPointInTimeFeatures: false;
    reason: string;
  };
  featureEngineering: {
    usableAsHistoricalPreMatchFeatures: false;
    reason: string;
    storedAndComplete: string[];
    partiallyStored: string[];
    unavailable: string[];
    unverified: string[];
  };
}

export function completenessPercent(nonNullCount: number, total: number): number | null {
  if (total <= 0) {
    return null;
  }
  return Math.round((nonNullCount / total) * 10000) / 100;
}

export function measureStatisticField(
  definition: MeasuredField,
  input: {
    total: number;
    nonNull: number;
    zeroCount: number | null;
    minimum: number | string | null;
    maximum: number | string | null;
    sum: number | null;
    payloads: number;
    payloadsWithKey: number | null;
    includeStatsRequested: number;
  },
): StatisticFieldReport {
  const nullCount = Math.max(0, input.total - input.nonNull);
  const classification = classifyStoredField({
    group: definition.group,
    totalRecords: input.total,
    nonNullCount: input.nonNull,
    payloads: input.payloads,
    payloadsWithKey: input.payloadsWithKey,
    includeStatsRequested: input.includeStatsRequested,
  });
  const meanApplicable = definition.kind !== "timestamp";
  return {
    id: definition.id,
    label: definition.label,
    group: definition.group,
    column: `PlayerSeasonStatistics.${definition.column}`,
    providerField: definition.providerField,
    providerFieldMapping: definition.group === "UNVERIFIED" || definition.providerField === null ? "not_mapped" : "mapped",
    totalPlayerSeasonRecords: input.total,
    nonNullCount: input.nonNull,
    nullCount,
    completenessPercent: completenessPercent(input.nonNull, input.total),
    zeroCount: definition.kind === "timestamp" ? null : input.zeroCount,
    zeroTreatedAsMissing: false,
    minimum: input.nonNull > 0 ? input.minimum : null,
    maximum: input.nonNull > 0 ? input.maximum : null,
    mean: meanApplicable ? roundedMean(input.sum, input.nonNull) : null,
    meanApplicable,
    availability: classification.availability,
    verification: classification.verification,
    providerKeyCount: input.payloadsWithKey,
    note: fieldNote(definition, classification.availability, input),
  };
}

export function classifyStoredField(input: {
  group: StatisticGroup;
  totalRecords: number;
  nonNullCount: number;
  payloads: number;
  payloadsWithKey: number | null;
  includeStatsRequested: number;
}): { availability: FieldAvailability; verification: FieldVerification } {
  if (input.totalRecords === 0) {
    return { availability: "NOT_IMPORTED", verification: "NOT_CHECKED" };
  }
  if (input.group === "UNVERIFIED") {
    return { availability: "UNVERIFIED", verification: "NOT_MAPPED" };
  }
  if (input.nonNullCount === input.totalRecords) {
    return { availability: "STORED", verification: "EMPIRICALLY_PRESENT" };
  }
  if (input.nonNullCount > 0) {
    return { availability: "PARTIALLY_STORED", verification: "EMPIRICALLY_PRESENT" };
  }
  if (input.payloads === 0 || input.payloadsWithKey === null) {
    return { availability: "UNVERIFIED", verification: "NOT_CHECKED" };
  }
  if (input.payloadsWithKey > 0) {
    return { availability: "PRESENT_ALL_NULL", verification: "EMPIRICALLY_PRESENT" };
  }
  if (input.group === "INCLUDE_STATS" && input.includeStatsRequested === 0) {
    return { availability: "UNVERIFIED", verification: "NOT_CHECKED" };
  }
  return { availability: "UNAVAILABLE", verification: "EMPIRICALLY_ABSENT" };
}

export function statisticalFieldCoverageLabel(fields: StatisticFieldReport[], totalRecords: number): string {
  if (totalRecords === 0) {
    return "NOT_CHECKED";
  }
  const base = fields.filter((item) => item.group === "BASE");
  const detailed = fields.filter((item) => item.group === "INCLUDE_STATS");
  const baseLabel = base.length > 0 && base.every((item) => item.availability === "STORED")
    ? "BASE_STORED"
    : base.some((item) => item.availability === "STORED" || item.availability === "PARTIALLY_STORED" || item.availability === "PRESENT_ALL_NULL")
      ? "BASE_PARTIAL"
      : "BASE_UNAVAILABLE";
  const detailedLabel = detailed.length > 0 && detailed.every((item) => item.availability === "UNAVAILABLE")
    ? "INCLUDE_STATS_UNAVAILABLE"
    : detailed.every((item) => item.availability === "STORED")
      ? "INCLUDE_STATS_STORED"
      : detailed.every((item) => item.availability === "UNVERIFIED" || item.availability === "NOT_IMPORTED")
        ? "INCLUDE_STATS_UNVERIFIED"
        : "INCLUDE_STATS_PARTIAL";
  return `${baseLabel}; ${detailedLabel}; UNVERIFIED_FIELDS_NOT_MAPPED`;
}

export function summarizeMemberships(input: {
  storedPlayers: number;
  playersWithMembershipRecords: number;
  membershipRecords: number;
  uniqueMappedClubs: number;
  mappedMembershipRecords: number;
  uniqueMappedExternalClubs: number;
  playersWithMultipleClubMemberships: number;
  unresolvedMemberships: number;
  ambiguousMemberships: number;
  playersWithNoMappedClub: number;
  membershipKinds: MembershipKindCount[];
}): MembershipDiagnostics {
  const extraMembershipRows = input.membershipRecords - input.playersWithMembershipRecords;
  const kindText = input.membershipKinds.map((kind) => `${kind.membershipKind}/${kind.resolutionStatus}: ${kind.count}`).join(", ");
  return {
    storedPlayers: input.storedPlayers,
    uniquePlayers: input.storedPlayers,
    playersWithMembershipRecords: input.playersWithMembershipRecords,
    membershipRecords: input.membershipRecords,
    clubsWithMappedMemberships: input.uniqueMappedClubs,
    clubsWithMappedMembershipsDefinition: "Distinct internal team ids on memberships whose resolution status is MAPPED. Membership rows are not clubs.",
    mappedMembershipRecords: input.mappedMembershipRecords,
    uniqueMappedExternalClubs: input.uniqueMappedExternalClubs,
    playersWithMultipleClubMemberships: input.playersWithMultipleClubMemberships,
    extraMembershipRows,
    unresolvedMemberships: input.unresolvedMemberships,
    ambiguousMemberships: input.ambiguousMemberships,
    playersWithNoMappedClub: input.playersWithNoMappedClub,
    membershipKinds: input.membershipKinds,
    explanation: [
      `${input.membershipRecords} membership records belong to ${input.playersWithMembershipRecords} of ${input.storedPlayers} stored players.`,
      `${input.playersWithMultipleClubMemberships} players have more than one membership, which accounts for ${extraMembershipRows} rows beyond one membership per player.`,
      `Unique mapped clubs: ${input.uniqueMappedClubs}. This count is distinct team ids, not membership rows.`,
      `Unresolved memberships: ${input.unresolvedMemberships}. Ambiguous memberships: ${input.ambiguousMemberships}. Players with no mapped club: ${input.playersWithNoMappedClub}.`,
      kindText ? `Membership kinds: ${kindText}.` : "",
      "Valid membership rows are left unchanged.",
    ]
      .filter((part) => part.length > 0)
      .join(" "),
  };
}

export function isPaginationComplete(row: Pick<StoredCheckpoint, "status" | "pagesCompleted" | "pagesExpected">): boolean {
  return row.status === "COMPLETED" && row.pagesExpected !== null && row.pagesCompleted >= row.pagesExpected;
}

export function classifyImportCheckpoints(checkpoints: StoredCheckpoint[]): CheckpointReport {
  const groups = new Map<string, StoredCheckpoint[]>();
  for (const checkpoint of checkpoints) {
    const key = [
      checkpoint.category,
      checkpoint.competitionCountry,
      checkpoint.competitionName,
      checkpoint.seasonName,
      checkpoint.seasonExternalId,
    ].join("\u0000");
    const group = groups.get(key) ?? [];
    group.push(checkpoint);
    groups.set(key, group);
  }
  const effective: ClassifiedCheckpoint[] = [];
  const previousAttempts: ClassifiedCheckpoint[] = [];
  let duplicateActiveCheckpoints = false;
  for (const group of groups.values()) {
    const interpretation = checkpointInterpretation(group);
    if (interpretation === "DUPLICATE_ACTIVE") {
      duplicateActiveCheckpoints = true;
    }
    const chosen = group.reduce((best, candidate) => (preferCheckpoint(candidate, best) ? candidate : best));
    effective.push(serializeCheckpoint(chosen, "EFFECTIVE", interpretation));
    const rest = group
      .filter((candidate) => candidate.id !== chosen.id)
      .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
    for (const candidate of rest) {
      previousAttempts.push(serializeCheckpoint(candidate, "PREVIOUS_CONFIGURATION", interpretation));
    }
  }
  effective.sort(compareClassified);
  previousAttempts.sort(compareClassified);
  return { duplicateActiveCheckpoints, effective, previousAttempts };
}

export function applyStoredPlayerCoverage(rows: Array<Record<string, string>>, health: PlayerHealthReport): Array<Record<string, string>> {
  return rows.map((row) => {
    const stats = findLeagueSeason(health.seasonsWithStoredStatistics, row);
    const fields = findLeagueSeason(health.statisticsFields.byLeagueSeason, row);
    const lineups = findLeagueSeason(health.lineupAppearancesBySeason, row);
    const playerCheckpoint = findCheckpoint(health.checkpoints.effective, row, "PLAYER_STATISTICS");
    const previousPlayer = health.checkpoints.previousAttempts.filter(
      (checkpoint) => sameLeagueSeason(checkpoint, row) && checkpoint.category === "PLAYER_STATISTICS",
    );
    const lineupCheckpoint = findCheckpoint(health.checkpoints.effective, row, "MATCH_LINEUPS");
    const attempted = Boolean(playerCheckpoint) || previousPlayer.length > 0 || (stats?.records ?? 0) > 0;
    const paginationComplete = playerCheckpoint?.paginationComplete === true;
    const playerStatistics = !attempted ? "NOT_CHECKED" : paginationComplete ? "PAGINATION_COMPLETED" : playerCheckpoint?.status === "FAILED" ? "FAILED" : "PARTIAL";
    const playerImportCompleted = !attempted ? "NOT_ATTEMPTED" : paginationComplete ? "COMPLETED" : (playerCheckpoint?.status ?? "NOT_COMPLETED");
    const statisticalFieldCoverage = fields?.summary ?? "NOT_CHECKED";
    const matchLineups = lineupStatus(lineups?.appearances ?? 0, lineupCheckpoint);
    const historicalPointInTime = !attempted && (stats?.records ?? 0) === 0
      ? "NOT_CHECKED"
      : (stats?.verifiedHistoricalSnapshots ?? 0) > 0
        ? "VERIFIED_SNAPSHOTS_PRESENT"
        : "NOT_READY";
    return {
      ...row,
      playerImportAttempted: attempted ? "ATTEMPTED" : "NOT_ATTEMPTED",
      playerImportCompleted,
      playerStatistics,
      statisticalFieldCoverage,
      storedPlayerSeasonRecords: String(stats?.records ?? 0),
      matchLineups,
      matchParticipation: matchLineups,
      historicalPointInTime,
      injuriesAndSuspensions: row.injuriesAndSuspensions ?? "UNAVAILABLE",
      evidence: coverageEvidence({
        seasonIdentifier: row.seasonIdentifier ?? "NOT_CHECKED",
        attempted,
        paginationComplete,
        pagesCompleted: playerCheckpoint?.pagesCompleted ?? null,
        pagesExpected: playerCheckpoint?.pagesExpected ?? null,
        storedRecords: stats?.records ?? 0,
        statisticalFieldCoverage,
        matchLineups,
        historicalPointInTime,
        previousConfigurations: previousPlayer.length,
      }),
    };
  });
}

export function emptyPlayerHealth(): PlayerHealthReport {
  const overall = emptyFieldSection();
  return {
    provider: "footystats",
    providerRequests: 0,
    database: "unavailable",
    imported: false,
    players: 0,
    mappedPlayers: 0,
    unresolvedMemberships: 0,
    ambiguousNameCandidates: 0,
    memberships: 0,
    seasonStatistics: 0,
    snapshotsByProvenance: {},
    observations: 0,
    lineupAppearances: 0,
    latestFirstObservedAt: null,
    checkpoints: { duplicateActiveCheckpoints: false, effective: [], previousAttempts: [] },
    inspection: {
      ...summarizeMemberships({
        storedPlayers: 0,
        playersWithMembershipRecords: 0,
        membershipRecords: 0,
        uniqueMappedClubs: 0,
        mappedMembershipRecords: 0,
        uniqueMappedExternalClubs: 0,
        playersWithMultipleClubMemberships: 0,
        unresolvedMemberships: 0,
        ambiguousMemberships: 0,
        playersWithNoMappedClub: 0,
        membershipKinds: [],
      }),
      unresolvedIdentities: 0,
      safeHistoricalSnapshots: 0,
      seasonsWithStatistics: 0,
    },
    statisticsFields: { overall, byLeagueSeason: [] },
    seasonsWithStoredStatistics: [],
    lineupAppearancesBySeason: [],
    historicalPointInTime: {
      verifiedHistoricalSnapshots: 0,
      currentObservations: 0,
      reconstructedHistoricalSnapshots: 0,
      unknownProvenance: 0,
      currentObservationIsVerifiedHistorical: false,
      readyForHistoricalPointInTimeFeatures: false,
      reason: "No player rows are stored. CURRENT_OBSERVATION is not verified historical data.",
    },
    featureEngineering: featureEngineeringFrom(overall),
  };
}

export async function collectPlayerHealth(prisma: PrismaClient): Promise<PlayerHealthReport> {
  const [
    players,
    mappedPlayers,
    membershipRecords,
    unresolvedMemberships,
    ambiguousMemberships,
    ambiguousNameCandidates,
    unresolvedIdentities,
    seasonStatistics,
    snapshotGroups,
    observations,
    lineupAppearances,
    latestObservation,
    safeHistoricalSnapshots,
    checkpointRows,
    membershipKinds,
    membershipCounts,
    overallAggregate,
    seasonAggregates,
    overallPayload,
    seasonPayloads,
    overallRequests,
    seasonRequests,
    provenanceRows,
    lineupRows,
  ] = await Promise.all([
    prisma.player.count(),
    prisma.providerEntityMapping.count({ where: { entityType: "PLAYER" } }),
    prisma.playerTeamMembership.count(),
    prisma.playerTeamMembership.count({ where: { resolutionStatus: "UNRESOLVED" } }),
    prisma.playerTeamMembership.count({ where: { resolutionStatus: "AMBIGUOUS" } }),
    prisma.playerIdentityReview.count({ where: { status: "AMBIGUOUS" } }),
    prisma.playerIdentityReview.count({ where: { status: { in: ["UNRESOLVED", "AMBIGUOUS"] } } }),
    prisma.playerSeasonStatistics.count(),
    prisma.playerStatisticsSnapshot.groupBy({ by: ["provenance"], _count: { _all: true } }),
    prisma.playerDataObservation.count(),
    prisma.playerMatchStatistics.count({ where: { lineupRole: { not: null } } }),
    prisma.playerDataObservation.findFirst({ orderBy: { firstObservedAt: "desc" }, select: { firstObservedAt: true } }),
    prisma.playerStatisticsSnapshot.count({ where: { provenance: "VERIFIED_HISTORICAL_SNAPSHOT" } }),
    prisma.historicalImportCheckpoint.findMany({
      where: { category: { in: ["PLAYER_STATISTICS", "MATCH_LINEUPS"] } },
      include: { attempts: { orderBy: { startedAt: "asc" } } },
    }),
    prisma.playerTeamMembership.groupBy({ by: ["membershipKind", "resolutionStatus"], _count: { _all: true } }),
    readMembershipCounts(prisma),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(statisticAggregateSql(false)),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(statisticAggregateSql(true)),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(payloadAggregateSql(false)),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(payloadAggregateSql(true)),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(requestAggregateSql(false)),
    prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(requestAggregateSql(true)),
    prisma.$queryRaw<Array<{ league: string; country: string; season: string; provenance: string; records: number }>>`
      SELECT c.name AS league, c.country AS country, s.name AS season, pss.provenance::text AS provenance, COUNT(*)::int AS records
      FROM "PlayerSeasonStatistics" pss
      JOIN "Season" s ON s.id = pss."seasonId"
      JOIN "Competition" c ON c.id = s."competitionId"
      GROUP BY c.name, c.country, s.name, pss.provenance
    `,
    prisma.$queryRaw<Array<{ league: string; country: string; season: string; appearances: number }>>`
      SELECT c.name AS league, c.country AS country, s.name AS season, COUNT(*)::int AS appearances
      FROM "PlayerMatchStatistics" pms
      JOIN "Match" m ON m.id = pms."matchId"
      JOIN "Season" s ON s.id = m."seasonId"
      JOIN "Competition" c ON c.id = s."competitionId"
      WHERE pms."lineupRole" IS NOT NULL
      GROUP BY c.name, c.country, s.name
    `,
  ]);
  const snapshotsByProvenance = Object.fromEntries(snapshotGroups.map((row) => [row.provenance, row._count._all]));
  const overallPayloadRow = overallPayload[0] ?? {};
  const overallRequestRow = overallRequests[0] ?? {};
  const overall = buildFieldSection(overallAggregate[0], overallPayloadRow, overallRequestRow);
  const byLeagueSeason = seasonAggregates.map((row) => {
    const league = text(row.league);
    const country = text(row.country);
    const season = text(row.season);
    const payload = seasonPayloads.find((item) => text(item.league) === league && text(item.country) === country && text(item.season) === season);
    const request = seasonRequests.find((item) => text(item.league) === league && text(item.country) === country && text(item.season) === season);
    return { league, country, season, ...buildFieldSection(row, payload ?? {}, request ?? {}) };
  });
  const seasonsWithStoredStatistics = seasonsFromProvenance(provenanceRows);
  const membership = summarizeMemberships({
    storedPlayers: players,
    playersWithMembershipRecords: membershipCounts.playersWithMembershipRecords,
    membershipRecords,
    uniqueMappedClubs: membershipCounts.uniqueMappedClubs,
    mappedMembershipRecords: membershipCounts.mappedMembershipRecords,
    uniqueMappedExternalClubs: membershipCounts.uniqueMappedExternalClubs,
    playersWithMultipleClubMemberships: membershipCounts.playersWithMultipleClubMemberships,
    unresolvedMemberships,
    ambiguousMemberships,
    playersWithNoMappedClub: membershipCounts.playersWithNoMappedClub,
    membershipKinds: membershipKinds
      .map((kind) => ({ membershipKind: kind.membershipKind, resolutionStatus: kind.resolutionStatus, count: kind._count._all }))
      .sort((left, right) => `${left.membershipKind}:${left.resolutionStatus}`.localeCompare(`${right.membershipKind}:${right.resolutionStatus}`)),
  });
  const classified = classifyImportCheckpoints(checkpointRows.filter(isPlayerCheckpoint).map(toStoredCheckpoint));
  const historicalPointInTime = historicalReadiness(snapshotsByProvenance);
  return {
    provider: "footystats",
    providerRequests: 0,
    database: "available",
    imported: players > 0 || observations > 0,
    players,
    mappedPlayers,
    unresolvedMemberships,
    ambiguousNameCandidates,
    memberships: membershipRecords,
    seasonStatistics,
    snapshotsByProvenance,
    observations,
    lineupAppearances,
    latestFirstObservedAt: latestObservation?.firstObservedAt.toISOString() ?? null,
    checkpoints: classified,
    inspection: {
      ...membership,
      unresolvedIdentities,
      safeHistoricalSnapshots,
      seasonsWithStatistics: seasonsWithStoredStatistics.length,
    },
    statisticsFields: { overall, byLeagueSeason },
    seasonsWithStoredStatistics,
    lineupAppearancesBySeason: lineupRows.map((row) => ({
      league: row.league,
      country: row.country,
      season: row.season,
      appearances: number(row.appearances) ?? 0,
    })),
    historicalPointInTime,
    featureEngineering: featureEngineeringFrom(overall),
  };
}

function field(
  id: string,
  label: string,
  column: string,
  providerField: string | null,
  group: StatisticGroup,
  kind: StatisticValueKind,
): MeasuredField {
  return {
    id,
    label,
    column,
    providerField,
    group,
    kind,
    unverifiedReason: providerField ? (UNVERIFIED_REASON.get(providerField) ?? null) : null,
  };
}

function fieldNote(
  definition: MeasuredField,
  availability: FieldAvailability,
  input: { includeStatsRequested: number; payloadsWithKey: number | null },
): string {
  if (definition.group === "UNVERIFIED") {
    const reason = definition.unverifiedReason
      ?? (definition.id === "shots"
        ? "No confirmed player shot-count field is mapped. detailed.shots_per_game_overall is a rate and is not stored as a shot count."
        : "No confirmed shots-on-target field is mapped.");
    const presence = input.payloadsWithKey === null
      ? "No provider field is mapped, so a stored key was not treated as this column."
      : input.payloadsWithKey > 0
        ? "A candidate key is present in stored payloads and still is not copied into the column."
        : "The candidate key is also absent from the stored payloads. That absence is not a confirmed provider gap, because the field was not verified.";
    return `${reason} ${presence}`;
  }
  if (availability === "NOT_IMPORTED") {
    return "No player-season rows are stored, so this field has not been measured.";
  }
  if (availability === "UNAVAILABLE") {
    return definition.group === "INCLUDE_STATS"
      ? "include=stats was requested on stored observations, and this key is absent from the stored player payloads. The column stays null. Zero is not written in its place."
      : "The provider key is absent from the stored player payloads. The column stays null. Zero is not written in its place.";
  }
  if (availability === "UNVERIFIED") {
    return "The stored rows do not verify this field. A null column is not evidence that the provider omitted it.";
  }
  if (availability === "PRESENT_ALL_NULL") {
    return "The provider key is present and every stored value is null. Null stays null. Zero is a separate measured value and does not appear here.";
  }
  if (definition.kind === "timestamp") {
    return "A positive provider timestamp is stored. Zero and negative timestamps stay null and are not counted as a zero instant.";
  }
  return "Stored non-null values include zeros. Zero is a measured value, not a missing value.";
}

function roundedMean(sum: number | null, nonNull: number): number | null {
  if (sum === null || nonNull <= 0) {
    return null;
  }
  return Math.round((sum / nonNull) * 10000) / 10000;
}

function emptyFieldSection(): StatisticFieldSection {
  const fields = MEASURED_STATISTIC_FIELDS.map((definition) =>
    measureStatisticField(definition, {
      total: 0,
      nonNull: 0,
      zeroCount: definition.kind === "timestamp" ? null : 0,
      minimum: null,
      maximum: null,
      sum: null,
      payloads: 0,
      payloadsWithKey: definition.providerField ? 0 : null,
      includeStatsRequested: 0,
    }),
  );
  return sectionFrom(fields, 0, 0, 0, 0);
}

function buildFieldSection(
  aggregate: Record<string, unknown> | undefined,
  payload: Record<string, unknown>,
  request: Record<string, unknown>,
): StatisticFieldSection {
  const total = number(aggregate?.total) ?? 0;
  const payloads = number(payload.payloads) ?? 0;
  const detailedObjects = number(payload.detailed_objects) ?? 0;
  const includeStatsRequested = number(request.include_stats) ?? 0;
  const fields = MEASURED_STATISTIC_FIELDS.map((definition) => {
    const minimum = definition.kind === "timestamp" ? instant(aggregate?.[`${definition.id}_min`]) : numeric(aggregate?.[`${definition.id}_min`], definition.kind);
    const maximum = definition.kind === "timestamp" ? instant(aggregate?.[`${definition.id}_max`]) : numeric(aggregate?.[`${definition.id}_max`], definition.kind);
    return measureStatisticField(definition, {
      total,
      nonNull: number(aggregate?.[`${definition.id}_non_null`]) ?? 0,
      zeroCount: definition.kind === "timestamp" ? null : (number(aggregate?.[`${definition.id}_zero`]) ?? 0),
      minimum,
      maximum,
      sum: definition.kind === "timestamp" ? null : number(aggregate?.[`${definition.id}_sum`]),
      payloads,
      payloadsWithKey: definition.providerField ? (number(payload[`${definition.id}_key`]) ?? 0) : null,
      includeStatsRequested,
    });
  });
  return sectionFrom(fields, total, payloads, detailedObjects, includeStatsRequested);
}

function sectionFrom(
  fields: StatisticFieldReport[],
  total: number,
  payloads: number,
  detailedObjects: number,
  includeStatsRequested: number,
): StatisticFieldSection {
  return {
    totalPlayerSeasonRecords: total,
    storedPayloads: payloads,
    storedPayloadsWithDetailedObject: detailedObjects,
    includeStatsRequestedObservations: includeStatsRequested,
    zeroTreatedAsMissing: false,
    substitutionFields: ["substitutionsOn", "substitutionsOff"],
    summary: statisticalFieldCoverageLabel(fields, total),
    base: fields.filter((item) => item.group === "BASE"),
    includeStats: fields.filter((item) => item.group === "INCLUDE_STATS"),
    unverified: fields.filter((item) => item.group === "UNVERIFIED"),
    fields,
  };
}

function featureEngineeringFrom(section: StatisticFieldSection): PlayerHealthReport["featureEngineering"] {
  return {
    usableAsHistoricalPreMatchFeatures: false,
    reason: "A stored season total is not a pre-match feature. CURRENT_OBSERVATION is not a verified historical snapshot, and this diagnostic does not change publication timestamps.",
    storedAndComplete: section.fields.filter((item) => item.availability === "STORED").map((item) => item.id),
    partiallyStored: section.fields.filter((item) => item.availability === "PARTIALLY_STORED" || item.availability === "PRESENT_ALL_NULL").map((item) => item.id),
    unavailable: section.fields.filter((item) => item.availability === "UNAVAILABLE").map((item) => item.id),
    unverified: section.fields.filter((item) => item.group === "UNVERIFIED" || item.availability === "UNVERIFIED").map((item) => item.id),
  };
}

function historicalReadiness(snapshotsByProvenance: Record<string, number>): PlayerHealthReport["historicalPointInTime"] {
  const verifiedHistoricalSnapshots = snapshotsByProvenance.VERIFIED_HISTORICAL_SNAPSHOT ?? 0;
  const currentObservations = snapshotsByProvenance.CURRENT_OBSERVATION ?? 0;
  return {
    verifiedHistoricalSnapshots,
    currentObservations,
    reconstructedHistoricalSnapshots: snapshotsByProvenance.RECONSTRUCTED_HISTORICAL_SNAPSHOT ?? 0,
    unknownProvenance: snapshotsByProvenance.UNKNOWN_PROVENANCE ?? 0,
    currentObservationIsVerifiedHistorical: false,
    readyForHistoricalPointInTimeFeatures: false,
    reason: verifiedHistoricalSnapshots > 0
      ? "Verified historical snapshot rows exist. This diagnostic still does not treat them as pre-match features, because each publishedAt and asOf must be strictly before the prediction cutoff."
      : "CURRENT_OBSERVATION snapshots are not verified historical data. A null publication time stays null.",
  };
}

function seasonsFromProvenance(rows: Array<{ league: string; country: string; season: string; provenance: string; records: number }>): StoredSeasonStatistics[] {
  const grouped = new Map<string, StoredSeasonStatistics>();
  for (const row of rows) {
    const key = leagueSeasonKey(row.country, row.league, row.season);
    const current = grouped.get(key) ?? {
      league: row.league,
      country: row.country,
      season: row.season,
      records: 0,
      provenances: {},
      verifiedHistoricalSnapshots: 0,
      currentObservations: 0,
    };
    const records = number(row.records) ?? 0;
    current.records += records;
    current.provenances[row.provenance] = records;
    if (row.provenance === "VERIFIED_HISTORICAL_SNAPSHOT") {
      current.verifiedHistoricalSnapshots += records;
    }
    if (row.provenance === "CURRENT_OBSERVATION") {
      current.currentObservations += records;
    }
    grouped.set(key, current);
  }
  return [...grouped.values()];
}

async function readMembershipCounts(prisma: PrismaClient): Promise<{
  playersWithMembershipRecords: number;
  uniqueMappedClubs: number;
  mappedMembershipRecords: number;
  uniqueMappedExternalClubs: number;
  playersWithMultipleClubMemberships: number;
  playersWithNoMappedClub: number;
}> {
  const [playersWithMembership, clubs, mappedRows, externalClubs, multiple, unmappedPlayers] = await Promise.all([
    prisma.$queryRaw<Array<{ count: number }>>`SELECT COUNT(DISTINCT "playerId")::int AS count FROM "PlayerTeamMembership"`,
    prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(DISTINCT "teamId")::int AS count
      FROM "PlayerTeamMembership"
      WHERE "resolutionStatus" = 'MAPPED' AND "teamId" IS NOT NULL
    `,
    prisma.playerTeamMembership.count({ where: { resolutionStatus: "MAPPED" } }),
    prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(DISTINCT "externalTeamId")::int AS count
      FROM "PlayerTeamMembership"
      WHERE "resolutionStatus" = 'MAPPED'
    `,
    prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS count
      FROM (
        SELECT "playerId"
        FROM "PlayerTeamMembership"
        GROUP BY "playerId"
        HAVING COUNT(*) > 1
      ) grouped
    `,
    prisma.$queryRaw<Array<{ count: number }>>`
      SELECT COUNT(*)::int AS count
      FROM "Player" player
      WHERE NOT EXISTS (
        SELECT 1
        FROM "PlayerTeamMembership" membership
        WHERE membership."playerId" = player.id
          AND membership."resolutionStatus" = 'MAPPED'
          AND membership."teamId" IS NOT NULL
      )
    `,
  ]);
  return {
    playersWithMembershipRecords: number(playersWithMembership[0]?.count) ?? 0,
    uniqueMappedClubs: number(clubs[0]?.count) ?? 0,
    mappedMembershipRecords: mappedRows,
    uniqueMappedExternalClubs: number(externalClubs[0]?.count) ?? 0,
    playersWithMultipleClubMemberships: number(multiple[0]?.count) ?? 0,
    playersWithNoMappedClub: number(unmappedPlayers[0]?.count) ?? 0,
  };
}

function statisticAggregateSql(grouped: boolean): string {
  const pieces = ["COUNT(*)::int AS total"];
  for (const definition of MEASURED_STATISTIC_FIELDS) {
    const column = quoteIdent(definition.column);
    const nonNull = quoteIdent(`${definition.id}_non_null`);
    const minimum = quoteIdent(`${definition.id}_min`);
    const maximum = quoteIdent(`${definition.id}_max`);
    pieces.push(`COUNT(${column})::int AS ${nonNull}`);
    pieces.push(`MIN(${column}) AS ${minimum}`);
    pieces.push(`MAX(${column}) AS ${maximum}`);
    if (definition.kind !== "timestamp") {
      pieces.push(`COUNT(*) FILTER (WHERE ${column} = 0)::int AS ${quoteIdent(`${definition.id}_zero`)}`);
      pieces.push(`SUM(${column})::float8 AS ${quoteIdent(`${definition.id}_sum`)}`);
    }
  }
  if (!grouped) {
    return `SELECT ${pieces.join(", ")} FROM "PlayerSeasonStatistics"`;
  }
  return `
    SELECT c.name AS league, c.country AS country, s.name AS season, ${pieces.join(", ")}
    FROM "PlayerSeasonStatistics" pss
    JOIN "Season" s ON s.id = pss."seasonId"
    JOIN "Competition" c ON c.id = s."competitionId"
    GROUP BY c.name, c.country, s.name
  `;
}

function payloadAggregateSql(grouped: boolean): string {
  const pieces = [
    "COUNT(*)::int AS payloads",
    "COUNT(*) FILTER (WHERE jsonb_typeof(payload->'detailed') = 'object')::int AS detailed_objects",
  ];
  for (const definition of MEASURED_STATISTIC_FIELDS) {
    if (!definition.providerField) {
      continue;
    }
    pieces.push(`COUNT(*) FILTER (WHERE ${payloadPredicate(definition.providerField)})::int AS ${quoteIdent(`${definition.id}_key`)}`);
  }
  if (!grouped) {
    return `SELECT ${pieces.join(", ")} FROM "RawProviderRecord" WHERE category = 'PLAYER'`;
  }
  return `
    SELECT c.name AS league, c.country AS country, s.name AS season, ${pieces.join(", ")}
    FROM "RawProviderRecord" raw
    JOIN "ProviderEntityMapping" mapping
      ON mapping."dataSourceId" = raw."dataSourceId"
     AND mapping."entityType" = 'SEASON'
     AND mapping."externalId" = split_part(raw."externalId", ':', 1)
    JOIN "Season" s ON s.id = mapping."seasonId"
    JOIN "Competition" c ON c.id = s."competitionId"
    WHERE raw.category = 'PLAYER'
    GROUP BY c.name, c.country, s.name
  `;
}

function requestAggregateSql(grouped: boolean): string {
  const pieces = [
    `COUNT(*)::int AS observations`,
    `COUNT(*) FILTER (WHERE "requestParameters"->>'include' = 'stats')::int AS include_stats`,
  ];
  if (!grouped) {
    return `SELECT ${pieces.join(", ")} FROM "PlayerDataObservation"`;
  }
  return `
    SELECT c.name AS league, c.country AS country, s.name AS season, ${pieces.join(", ")}
    FROM "PlayerDataObservation" observation
    JOIN "ProviderEntityMapping" mapping
      ON mapping."dataSourceId" = observation."dataSourceId"
     AND mapping."entityType" = 'SEASON'
     AND mapping."externalId" = observation."seasonExternalId"
    JOIN "Season" s ON s.id = mapping."seasonId"
    JOIN "Competition" c ON c.id = s."competitionId"
    GROUP BY c.name, c.country, s.name
  `;
}

function payloadPredicate(providerField: string): string {
  const parts = providerField.split(".");
  if (parts.length === 1) {
    return `payload ? '${assertKey(parts[0] ?? "")}'`;
  }
  if (parts.length === 2 && parts[0] === "detailed") {
    return `jsonb_typeof(payload->'detailed') = 'object' AND payload->'detailed' ? '${assertKey(parts[1] ?? "")}'`;
  }
  throw new Error(`Refusing to query an unexpected provider field: ${providerField}`);
}

function quoteIdent(name: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Refusing to query an unexpected column: ${name}`);
  }
  return `"${name}"`;
}

function assertKey(name: string): string {
  if (!/^[a-z0-9_]+$/.test(name)) {
    throw new Error(`Refusing to query an unexpected provider field: ${name}`);
  }
  return name;
}

function checkpointInterpretation(group: StoredCheckpoint[]): ClassifiedCheckpoint["interpretation"] {
  if (group.length < 2) {
    return "SINGLE";
  }
  const fingerprints = new Set(group.map((checkpoint) => checkpoint.configFingerprint));
  return fingerprints.size === group.length ? "HISTORICAL_CONFIGURATION" : "DUPLICATE_ACTIVE";
}

function preferCheckpoint(candidate: StoredCheckpoint, current: StoredCheckpoint): boolean {
  const candidateComplete = isPaginationComplete(candidate);
  const currentComplete = isPaginationComplete(current);
  if (candidateComplete !== currentComplete) {
    return candidateComplete;
  }
  const candidateStamp = candidate.completedAt?.getTime() ?? candidate.updatedAt.getTime();
  const currentStamp = current.completedAt?.getTime() ?? current.updatedAt.getTime();
  if (candidateStamp !== currentStamp) {
    return candidateStamp > currentStamp;
  }
  return candidate.updatedAt.getTime() > current.updatedAt.getTime();
}

function serializeCheckpoint(
  row: StoredCheckpoint,
  role: ClassifiedCheckpoint["role"],
  interpretation: ClassifiedCheckpoint["interpretation"],
): ClassifiedCheckpoint {
  return {
    role,
    interpretation,
    id: row.id,
    competitionName: row.competitionName,
    competitionCountry: row.competitionCountry,
    competitionExternalId: row.competitionExternalId,
    seasonName: row.seasonName,
    seasonExternalId: row.seasonExternalId,
    category: row.category,
    configFingerprint: row.configFingerprint,
    status: row.status,
    paginationComplete: isPaginationComplete(row),
    pagesCompleted: row.pagesCompleted,
    pagesExpected: row.pagesExpected,
    recordsPersisted: row.recordsPersisted,
    recordsPersistedScope: "LAST_ATTEMPT",
    providerTotalResults: row.providerTotalResults,
    attemptCount: row.attemptCount,
    lastError: row.lastError,
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
    updatedAt: row.updatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    historyNote: historyNote(interpretation, role),
    attempts: [...row.attempts]
      .sort((left, right) => left.startedAt.getTime() - right.startedAt.getTime())
      .map((attempt) => ({
        id: attempt.id,
        status: attempt.status,
        startedAt: attempt.startedAt.toISOString(),
        completedAt: iso(attempt.completedAt),
        pagesFetched: attempt.pagesFetched,
        recordsPersisted: attempt.recordsPersisted,
        errorMessage: attempt.errorMessage,
      })),
  };
}

function historyNote(interpretation: ClassifiedCheckpoint["interpretation"], role: ClassifiedCheckpoint["role"]): string {
  if (interpretation === "DUPLICATE_ACTIVE") {
    return "More than one stored checkpoint shares a config fingerprint. Audit rows were not deleted.";
  }
  if (interpretation === "HISTORICAL_CONFIGURATION" && role === "EFFECTIVE") {
    return "A different config fingerprint for this league-season remains stored as a previous attempt. This row is the effective import status.";
  }
  if (interpretation === "HISTORICAL_CONFIGURATION") {
    return "This checkpoint belongs to an earlier import configuration. It is audit history, not the effective status.";
  }
  return "This is the only stored checkpoint for this league-season and category.";
}

function compareClassified(left: ClassifiedCheckpoint, right: ClassifiedCheckpoint): number {
  return `${left.competitionName}:${left.seasonName}:${left.category}:${left.createdAt}`.localeCompare(
    `${right.competitionName}:${right.seasonName}:${right.category}:${right.createdAt}`,
  );
}

function isPlayerCheckpoint<T extends { category: string }>(
  row: T,
): row is T & { category: "PLAYER_STATISTICS" | "MATCH_LINEUPS" } {
  return row.category === "PLAYER_STATISTICS" || row.category === "MATCH_LINEUPS";
}

function toStoredCheckpoint(row: {
  id: string;
  competitionName: string;
  competitionCountry: string;
  competitionExternalId: string;
  seasonName: string;
  seasonExternalId: string;
  category: "PLAYER_STATISTICS" | "MATCH_LINEUPS";
  configFingerprint: string;
  status: CheckpointStatus;
  pagesCompleted: number;
  pagesExpected: number | null;
  recordsPersisted: number;
  providerTotalResults: number | null;
  attemptCount: number;
  lastError: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  updatedAt: Date;
  createdAt: Date;
  attempts: Array<{
    id: string;
    status: CheckpointStatus;
    startedAt: Date;
    completedAt: Date | null;
    pagesFetched: number;
    recordsPersisted: number;
    errorMessage: string | null;
  }>;
}): StoredCheckpoint {
  return {
    id: row.id,
    competitionName: row.competitionName,
    competitionCountry: row.competitionCountry,
    competitionExternalId: row.competitionExternalId,
    seasonName: row.seasonName,
    seasonExternalId: row.seasonExternalId,
    category: row.category,
    configFingerprint: row.configFingerprint,
    status: row.status,
    pagesCompleted: row.pagesCompleted,
    pagesExpected: row.pagesExpected,
    recordsPersisted: row.recordsPersisted,
    providerTotalResults: row.providerTotalResults,
    attemptCount: row.attemptCount,
    lastError: row.lastError,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    attempts: row.attempts.map((attempt) => ({
      id: attempt.id,
      status: attempt.status,
      startedAt: attempt.startedAt,
      completedAt: attempt.completedAt,
      pagesFetched: attempt.pagesFetched,
      recordsPersisted: attempt.recordsPersisted,
      errorMessage: attempt.errorMessage,
    })),
  };
}

function coverageEvidence(input: {
  seasonIdentifier: string;
  attempted: boolean;
  paginationComplete: boolean;
  pagesCompleted: number | null;
  pagesExpected: number | null;
  storedRecords: number;
  statisticalFieldCoverage: string;
  matchLineups: string;
  historicalPointInTime: string;
  previousConfigurations: number;
}): string {
  const season = input.seasonIdentifier === "AVAILABLE"
    ? "Provider season id is available."
    : input.seasonIdentifier === "UNAVAILABLE"
      ? "No provider season id is stored."
      : "The season manifest was not available.";
  const imported = !input.attempted
    ? "No player import is stored for this league-season."
    : input.paginationComplete
      ? `Player import completed ${input.pagesCompleted}/${input.pagesExpected} pages and stored ${input.storedRecords} player-season rows. Completed pagination does not mean every statistical field was returned.`
      : "A player import was attempted and the effective checkpoint is not a completed pagination.";
  const history = input.previousConfigurations === 0
    ? ""
    : input.previousConfigurations === 1
      ? "1 earlier checkpoint configuration stays in the audit history."
      : `${input.previousConfigurations} earlier checkpoint configurations stay in the audit history.`;
  const lineups = input.matchLineups === "NOT_CHECKED"
    ? "Match lineups were not fetched. The lineup endpoint remains unverified."
    : `Match lineups: ${input.matchLineups}.`;
  const historical = input.historicalPointInTime === "NOT_READY"
    ? "CURRENT_OBSERVATION snapshots are not verified historical data."
    : input.historicalPointInTime === "VERIFIED_SNAPSHOTS_PRESENT"
      ? "Verified historical snapshots are stored. Each one still has to be strictly before a prediction cutoff."
      : "Historical point-in-time readiness was not checked because no player import is stored.";
  return [season, imported, history, `Statistical field coverage: ${input.statisticalFieldCoverage}.`, lineups, historical]
    .filter((part) => part.length > 0)
    .join(" ");
}

function lineupStatus(appearances: number, checkpoint: ClassifiedCheckpoint | undefined): string {
  if (appearances > 0) {
    return "STORED";
  }
  if (!checkpoint) {
    return "NOT_CHECKED";
  }
  return checkpoint.paginationComplete ? "PAGINATION_COMPLETED" : checkpoint.status;
}

function findCheckpoint(
  checkpoints: ClassifiedCheckpoint[],
  row: Record<string, string>,
  category: ClassifiedCheckpoint["category"],
): ClassifiedCheckpoint | undefined {
  return checkpoints.find((checkpoint) => checkpoint.category === category && sameLeagueSeason(checkpoint, row));
}

function findLeagueSeason<T extends { league: string; country: string; season: string }>(rows: T[], row: Record<string, string>): T | undefined {
  return rows.find((candidate) => candidate.league === row.league && candidate.country === row.country && candidate.season === row.season);
}

function sameLeagueSeason(checkpoint: { competitionName: string; competitionCountry: string; seasonName: string }, row: Record<string, string>): boolean {
  return checkpoint.competitionName === row.league && checkpoint.competitionCountry === row.country && checkpoint.seasonName === row.season;
}

function leagueSeasonKey(country: string, league: string, season: string): string {
  return `${country}\u0000${league}\u0000${season}`;
}

function number(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function numeric(value: unknown, kind: StatisticValueKind): number | null {
  const parsed = number(value);
  if (parsed === null) {
    return null;
  }
  if (kind === "integer") {
    return Math.trunc(parsed);
  }
  return Math.round(parsed * 10000) / 10000;
}

function instant(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}
