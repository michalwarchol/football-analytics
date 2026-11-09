import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@football-analytics/database";
import type { ParsedAppearance, ParsedLineup } from "./lineups.js";
import {
  duplicateNameCandidates,
  normalizeLeaguePlayer,
  sha256,
  type NormalizedLeaguePlayer,
  type PlayerSeasonNumbers,
} from "./normalize.js";
import { classifyPlayerProvenance, type PlayerSnapshotProvenance } from "./provenance.js";

export interface PlayerPageContext {
  dataSourceId: string;
  seasonId: string;
  seasonExternalId: string;
  importRunId: string;
  fetchedAt: Date;
  observedAt: Date;
  currentSeason: boolean;
  maxTime: Date | null;
  publishedAt: Date | null;
  requestParameters: Record<string, unknown>;
  endpoint: string;
}

export interface PagePersistResult {
  playersSeen: number;
  playersCreated: number;
  observationsInserted: number;
  observationsDeduplicated: number;
  snapshotsInserted: number;
  membershipsInserted: number;
  unresolvedTeams: number;
  duplicateNameCandidates: number;
  missingNames: number;
  issues: string[];
}

export async function loadIdentityIndex(prisma: PrismaClient, dataSourceId: string): Promise<IdentityIndex> {
  const mappings = await prisma.providerEntityMapping.findMany({
    where: { dataSourceId, entityType: { in: ["PLAYER", "TEAM", "MATCH"] } },
    select: { entityType: true, externalId: true, playerId: true, teamId: true, matchId: true },
  });
  const players = await prisma.player.findMany({ select: { id: true, name: true } });
  const names = new Map(players.map((player) => [player.id, player.name]));
  const index: IdentityIndex = { players: new Map(), teams: new Map(), matches: new Map(), names: [] };
  for (const mapping of mappings) {
    if (mapping.entityType === "PLAYER" && mapping.playerId) {
      index.players.set(mapping.externalId, mapping.playerId);
      index.names.push({
        externalPlayerId: mapping.externalId,
        playerId: mapping.playerId,
        name: names.get(mapping.playerId) ?? "",
      });
    }
    if (mapping.entityType === "TEAM" && mapping.teamId) {
      index.teams.set(mapping.externalId, mapping.teamId);
    }
    if (mapping.entityType === "MATCH" && mapping.matchId) {
      index.matches.set(mapping.externalId, mapping.matchId);
    }
  }
  return index;
}

export interface IdentityIndex {
  players: Map<string, string>;
  teams: Map<string, string>;
  matches: Map<string, string>;
  names: Array<{ externalPlayerId: string; playerId: string; name: string }>;
}

export async function persistLeaguePlayerPage(
  prisma: PrismaClient,
  context: PlayerPageContext,
  records: unknown[],
  index: IdentityIndex,
): Promise<PagePersistResult> {
  const result: PagePersistResult = {
    playersSeen: 0,
    playersCreated: 0,
    observationsInserted: 0,
    observationsDeduplicated: 0,
    snapshotsInserted: 0,
    membershipsInserted: 0,
    unresolvedTeams: 0,
    duplicateNameCandidates: 0,
    missingNames: 0,
    issues: [],
  };
  const seenInPage = new Set<string>();
  for (const record of records) {
    const normalized = normalizeLeaguePlayer(record);
    if (!normalized) {
      result.issues.push("missing_player_id");
      continue;
    }
    result.playersSeen += 1;
    if (seenInPage.has(normalized.externalPlayerId)) {
      result.issues.push(`duplicate_player_id:${normalized.externalPlayerId}`);
      continue;
    }
    seenInPage.add(normalized.externalPlayerId);
    if (normalized.nameMissing) {
      result.missingNames += 1;
    }
    const saved = await persistOne(prisma, context, record, normalized, index);
    result.playersCreated += saved.created ? 1 : 0;
    result.observationsInserted += saved.observationInserted ? 1 : 0;
    result.observationsDeduplicated += saved.observationInserted ? 0 : 1;
    result.snapshotsInserted += saved.snapshotInserted ? 1 : 0;
    result.membershipsInserted += saved.membershipsInserted;
    result.unresolvedTeams += saved.unresolvedTeams;
    result.duplicateNameCandidates += saved.duplicateNames;
    result.issues.push(...normalized.issues.map((issue) => `${normalized.externalPlayerId}:${issue}`));
  }
  return result;
}

async function persistOne(
  prisma: PrismaClient,
  context: PlayerPageContext,
  record: unknown,
  player: NormalizedLeaguePlayer,
  index: IdentityIndex,
): Promise<{
  created: boolean;
  observationInserted: boolean;
  snapshotInserted: boolean;
  membershipsInserted: number;
  unresolvedTeams: number;
  duplicateNames: number;
}> {
  const rawChecksum = sha256(record);
  const normalizedFingerprint = sha256({
    externalPlayerId: player.externalPlayerId,
    statistics: player.statistics,
    clubTeamId: player.clubTeamId,
    loanTeamId: player.loanTeamId,
    position: player.position,
  });
  const provenance = classifyPlayerProvenance({
    maxTime: context.maxTime,
    currentSeason: context.currentSeason,
    publishedAt: context.publishedAt,
  });
  return prisma.$transaction(async (tx) => {
    const existingRaw = await tx.rawProviderRecord.findUnique({
      where: {
        dataSourceId_category_externalId_checksum: {
          dataSourceId: context.dataSourceId,
          category: "PLAYER",
          externalId: `${context.seasonExternalId}:${player.externalPlayerId}`,
          checksum: rawChecksum,
        },
      },
    });
    if (!existingRaw) {
      await tx.rawProviderRecord.create({
        data: {
          dataSourceId: context.dataSourceId,
          category: "PLAYER",
          externalId: `${context.seasonExternalId}:${player.externalPlayerId}`,
          payload: record as Prisma.InputJsonValue,
          fetchedAt: context.fetchedAt,
          checksum: rawChecksum,
        },
      });
    }
    const identity = await ensurePlayer(tx, context, player, index);
    const observation = await tx.playerDataObservation.findUnique({
      where: {
        dataSourceId_endpoint_externalPlayerId_seasonExternalId_rawChecksum: {
          dataSourceId: context.dataSourceId,
          endpoint: context.endpoint,
          externalPlayerId: player.externalPlayerId,
          seasonExternalId: context.seasonExternalId,
          rawChecksum,
        },
      },
    });
    if (!observation) {
      await tx.playerDataObservation.create({
        data: {
          dataSourceId: context.dataSourceId,
          playerId: identity.playerId,
          externalPlayerId: player.externalPlayerId,
          seasonExternalId: context.seasonExternalId,
          endpoint: context.endpoint,
          requestParameters: context.requestParameters as Prisma.InputJsonValue,
          fetchedAt: context.fetchedAt,
          firstObservedAt: context.observedAt,
          publishedAt: context.publishedAt,
          requestedCutoff: context.maxTime,
          rawChecksum,
          normalizedFingerprint,
          importRunId: context.importRunId,
        },
      });
    }
    const duplicates = duplicateNameCandidates(index.names, player.name, player.externalPlayerId);
    for (const candidate of duplicates) {
      await tx.playerIdentityReview.upsert({
        where: {
          dataSourceId_externalPlayerId_reason: {
            dataSourceId: context.dataSourceId,
            externalPlayerId: player.externalPlayerId,
            reason: `duplicate_name_candidate:${candidate.externalPlayerId}`,
          },
        },
        create: {
          dataSourceId: context.dataSourceId,
          externalPlayerId: player.externalPlayerId,
          observedName: player.name,
          candidatePlayerId: candidate.playerId,
          status: "AMBIGUOUS",
          reason: `duplicate_name_candidate:${candidate.externalPlayerId}`,
        },
        update: { observedName: player.name },
      });
    }
    if (player.nameMissing) {
      await tx.playerIdentityReview.upsert({
        where: {
          dataSourceId_externalPlayerId_reason: {
            dataSourceId: context.dataSourceId,
            externalPlayerId: player.externalPlayerId,
            reason: "missing_name",
          },
        },
        create: {
          dataSourceId: context.dataSourceId,
          externalPlayerId: player.externalPlayerId,
          observedName: player.name,
          candidatePlayerId: identity.playerId,
          status: "UNRESOLVED",
          reason: "missing_name",
        },
        update: { observedName: player.name },
      });
    }
    const memberships = await ensureMemberships(tx, context, player, identity.playerId, index);
    const snapshotInserted = await ensureSnapshot(tx, context, player, identity.playerId, provenance, rawChecksum, normalizedFingerprint);
    return {
      created: identity.created,
      observationInserted: !observation,
      snapshotInserted,
      membershipsInserted: memberships.inserted,
      unresolvedTeams: memberships.unresolved,
      duplicateNames: duplicates.length,
    };
  });
}

async function ensurePlayer(
  tx: Prisma.TransactionClient,
  context: PlayerPageContext,
  player: NormalizedLeaguePlayer,
  index: IdentityIndex,
): Promise<{ playerId: string; created: boolean }> {
  const existingId = index.players.get(player.externalPlayerId);
  if (existingId) {
    const current = await tx.player.findUnique({ where: { id: existingId } });
    if (current) {
      await tx.player.update({
        where: { id: existingId },
        data: {
          position: current.position ?? player.position,
          nationality: current.nationality ?? player.nationality,
          dateOfBirth: current.dateOfBirth ?? (player.dateOfBirth ? new Date(`${player.dateOfBirth}T00:00:00.000Z`) : null),
        },
      });
    }
    return { playerId: existingId, created: false };
  }
  const created = await tx.player.create({
    data: {
      name: player.name,
      position: player.position,
      nationality: player.nationality,
      dateOfBirth: player.dateOfBirth ? new Date(`${player.dateOfBirth}T00:00:00.000Z`) : null,
    },
  });
  await tx.providerEntityMapping.create({
    data: {
      dataSourceId: context.dataSourceId,
      entityType: "PLAYER",
      externalId: player.externalPlayerId,
      playerId: created.id,
    },
  });
  index.players.set(player.externalPlayerId, created.id);
  index.names.push({ externalPlayerId: player.externalPlayerId, playerId: created.id, name: player.name });
  return { playerId: created.id, created: true };
}

async function ensureMemberships(
  tx: Prisma.TransactionClient,
  context: PlayerPageContext,
  player: NormalizedLeaguePlayer,
  playerId: string,
  index: IdentityIndex,
): Promise<{ inserted: number; unresolved: number }> {
  const specs = [
    player.clubTeamId ? { externalTeamId: player.clubTeamId, kind: "UNKNOWN" as const } : null,
    player.loanTeamId ? { externalTeamId: player.loanTeamId, kind: "LOAN" as const } : null,
  ].filter((item): item is { externalTeamId: string; kind: "UNKNOWN" | "LOAN" } => item !== null);
  let inserted = 0;
  let unresolved = 0;
  for (const spec of specs) {
    const teamId = index.teams.get(spec.externalTeamId) ?? null;
    if (!teamId) {
      unresolved += 1;
    }
    const existing = await tx.playerTeamMembership.findUnique({
      where: {
        playerId_seasonId_dataSourceId_externalTeamId_membershipKind: {
          playerId,
          seasonId: context.seasonId,
          dataSourceId: context.dataSourceId,
          externalTeamId: spec.externalTeamId,
          membershipKind: spec.kind,
        },
      },
    });
    if (!existing) {
      await tx.playerTeamMembership.create({
        data: {
          playerId,
          teamId,
          seasonId: context.seasonId,
          dataSourceId: context.dataSourceId,
          membershipKind: spec.kind,
          resolutionStatus: teamId ? "MAPPED" : "UNRESOLVED",
          externalTeamId: spec.externalTeamId,
          boundariesKnown: false,
          firstObservedAt: context.observedAt,
          fetchedAt: context.fetchedAt,
          publishedAt: context.publishedAt,
        },
      });
      inserted += 1;
      continue;
    }
    if (!existing.teamId && teamId) {
      await tx.playerTeamMembership.update({
        where: { id: existing.id },
        data: { teamId, resolutionStatus: "MAPPED" },
      });
    }
  }
  return { inserted, unresolved };
}

async function ensureSnapshot(
  tx: Prisma.TransactionClient,
  context: PlayerPageContext,
  player: NormalizedLeaguePlayer,
  playerId: string,
  provenance: PlayerSnapshotProvenance,
  rawChecksum: string,
  normalizedFingerprint: string,
): Promise<boolean> {
  const teamKey = player.clubTeamId ?? "unspecified";
  const cutoffKey = context.maxTime ? context.maxTime.toISOString() : "";
  const existing = await tx.playerStatisticsSnapshot.findUnique({
    where: {
      playerId_seasonId_dataSourceId_teamKey_provenance_cutoffKey_normalizedFingerprint: {
        playerId,
        seasonId: context.seasonId,
        dataSourceId: context.dataSourceId,
        teamKey,
        provenance,
        cutoffKey,
        normalizedFingerprint,
      },
    },
  });
  if (existing) {
    return false;
  }
  const statistics = statisticsPayload(player);
  await tx.playerStatisticsSnapshot.create({
    data: {
      playerId,
      seasonId: context.seasonId,
      dataSourceId: context.dataSourceId,
      teamKey,
      asOf: context.maxTime,
      cutoffKey,
      publishedAt: context.publishedAt,
      fetchedAt: context.fetchedAt,
      firstObservedAt: context.observedAt,
      provenance,
      sourceEndpoint: context.endpoint,
      statistics: statistics as Prisma.InputJsonValue,
      rawChecksum,
      normalizedFingerprint,
      importRunId: context.importRunId,
    },
  });
  await tx.playerSeasonStatistics.create({
    data: {
      playerId,
      seasonId: context.seasonId,
      teamId: player.clubTeamId ? (await teamId(tx, context.dataSourceId, player.clubTeamId)) : null,
      dataSourceId: context.dataSourceId,
      teamKey,
      ...numberColumns(player.statistics),
      lastMatchAt: player.lastMatchAt ? new Date(player.lastMatchAt) : null,
      additionalMetrics: player.statistics.additionalMetrics as Prisma.InputJsonValue | undefined,
      provenance,
      sourceEndpoint: context.endpoint,
      publishedAt: context.publishedAt,
      fetchedAt: context.fetchedAt,
      firstObservedAt: context.observedAt,
      rawChecksum,
      normalizedFingerprint,
      importRunId: context.importRunId,
    },
  });
  return true;
}

async function teamId(tx: Prisma.TransactionClient, dataSourceId: string, externalTeamId: string): Promise<string | null> {
  const mapping = await tx.providerEntityMapping.findUnique({
    where: {
      dataSourceId_entityType_externalId: { dataSourceId, entityType: "TEAM", externalId: externalTeamId },
    },
  });
  return mapping?.teamId ?? null;
}

function statisticsPayload(player: NormalizedLeaguePlayer): Record<string, unknown> {
  return {
    ...player.statistics,
    lastMatchAt: player.lastMatchAt,
    position: player.position,
    clubTeamId: player.clubTeamId,
    loanTeamId: player.loanTeamId,
  };
}

function numberColumns(statistics: PlayerSeasonNumbers) {
  return {
    appearances: statistics.appearances,
    starts: statistics.starts,
    minutesPlayed: statistics.minutesPlayed,
    minutesHome: statistics.minutesHome,
    minutesAway: statistics.minutesAway,
    substitutionsOn: statistics.substitutionsOn,
    substitutionsOff: statistics.substitutionsOff,
    goals: statistics.goals,
    assists: statistics.assists,
    expectedGoals: statistics.expectedGoals,
    expectedAssists: statistics.expectedAssists,
    shots: statistics.shots,
    shotsOnTarget: statistics.shotsOnTarget,
    keyPasses: statistics.keyPasses,
    tackles: statistics.tackles,
    interceptions: statistics.interceptions,
    blocks: statistics.blocks,
    clearances: statistics.clearances,
    yellowCards: statistics.yellowCards,
    redCards: statistics.redCards,
    goalsConceded: statistics.goalsConceded,
    cleanSheets: statistics.cleanSheets,
    saves: statistics.saves,
    savePercentage: statistics.savePercentage,
    goalsPrevented: statistics.goalsPrevented,
  };
}

export interface LineupPersistResult {
  inserted: number;
  deduplicated: number;
  unresolvedPlayers: number;
  unresolvedMatches: number;
  unresolvedTeams: number;
  issues: string[];
}

export async function persistParsedLineup(
  prisma: PrismaClient,
  input: {
    dataSourceId: string;
    matchExternalId: string;
    lineup: ParsedLineup;
    observedAt: Date;
    rawPayload: unknown;
  },
  index: IdentityIndex,
): Promise<LineupPersistResult> {
  const matchId = index.matches.get(input.matchExternalId) ?? null;
  if (!matchId) {
    return { inserted: 0, deduplicated: 0, unresolvedPlayers: 0, unresolvedMatches: 1, unresolvedTeams: 0, issues: ["unknown_match"] };
  }
  const match = await prisma.match.findUnique({ where: { id: matchId }, select: { homeTeamId: true, awayTeamId: true, seasonId: true } });
  if (!match) {
    return { inserted: 0, deduplicated: 0, unresolvedPlayers: 0, unresolvedMatches: 1, unresolvedTeams: 0, issues: ["unknown_match"] };
  }
  let inserted = 0;
  let deduplicated = 0;
  let unresolvedTeams = 0;
  const issues = [...input.lineup.issues];
  for (const appearance of input.lineup.appearances) {
    const teamId = teamForAppearance(appearance, match, index);
    if (!teamId) {
      unresolvedTeams += 1;
      issues.push(`unknown_team:${appearance.externalPlayerId}`);
      continue;
    }
    const playerId = await ensureLineupPlayer(prisma, input.dataSourceId, appearance, index, match.seasonId, input.observedAt);
    const checksum = sha256({ match: input.matchExternalId, appearance, classification: input.lineup.classification });
    const existing = await prisma.playerMatchStatistics.findUnique({
      where: { playerId_matchId_dataSourceId: { playerId, matchId, dataSourceId: input.dataSourceId } },
    });
    if (!existing) {
      await prisma.playerMatchStatistics.create({
        data: {
          playerId,
          matchId,
          teamId,
          dataSourceId: input.dataSourceId,
          minutesPlayed: appearance.minutesPlayed,
          goals: appearance.goals,
          assists: appearance.assists,
          yellowCards: appearance.yellowCards,
          redCards: appearance.redCards,
          lineupRole: appearance.role,
          lineupClassification: input.lineup.classification,
          substitutedInMinute: appearance.substitutedInMinute,
          substitutedOutMinute: appearance.substitutedOutMinute,
          lineupPublishedAt: input.lineup.publishedAt ? new Date(input.lineup.publishedAt) : null,
          lineupFirstObservedAt: input.observedAt,
          additionalMetrics: { rawChecksum: checksum } as Prisma.InputJsonValue,
        },
      });
      inserted += 1;
      continue;
    }
    deduplicated += 1;
    if (!existing.lineupFirstObservedAt) {
      await prisma.playerMatchStatistics.update({
        where: { id: existing.id },
        data: {
          lineupRole: existing.lineupRole ?? appearance.role,
          lineupClassification: existing.lineupClassification ?? input.lineup.classification,
          lineupPublishedAt: existing.lineupPublishedAt ?? (input.lineup.publishedAt ? new Date(input.lineup.publishedAt) : null),
          lineupFirstObservedAt: input.observedAt,
          substitutedInMinute: existing.substitutedInMinute ?? appearance.substitutedInMinute,
          substitutedOutMinute: existing.substitutedOutMinute ?? appearance.substitutedOutMinute,
        },
      });
    }
  }
  await prisma.rawProviderRecord.create({
    data: {
      id: randomUUID(),
      dataSourceId: input.dataSourceId,
      category: "MATCH",
      externalId: `lineup:${input.matchExternalId}:${sha256(input.rawPayload).slice(0, 16)}`,
      payload: input.rawPayload as Prisma.InputJsonValue,
      fetchedAt: input.observedAt,
      checksum: sha256(input.rawPayload),
    },
  }).catch(() => undefined);
  return { inserted, deduplicated, unresolvedPlayers: 0, unresolvedMatches: 0, unresolvedTeams, issues };
}

function teamForAppearance(
  appearance: ParsedAppearance,
  match: { homeTeamId: string; awayTeamId: string },
  index: IdentityIndex,
): string | null {
  if (appearance.externalTeamId) {
    return index.teams.get(appearance.externalTeamId) ?? null;
  }
  if (appearance.side === "home") {
    return match.homeTeamId;
  }
  if (appearance.side === "away") {
    return match.awayTeamId;
  }
  return null;
}

async function ensureLineupPlayer(
  prisma: PrismaClient,
  dataSourceId: string,
  appearance: ParsedAppearance,
  index: IdentityIndex,
  seasonId: string,
  observedAt: Date,
): Promise<string> {
  const existing = index.players.get(appearance.externalPlayerId);
  if (existing) {
    return existing;
  }
  const player = await prisma.player.create({
    data: {
      name: appearance.playerName ?? `provider-player:${appearance.externalPlayerId}`,
      position: appearance.position,
    },
  });
  await prisma.providerEntityMapping.create({
    data: { dataSourceId, entityType: "PLAYER", externalId: appearance.externalPlayerId, playerId: player.id },
  });
  index.players.set(appearance.externalPlayerId, player.id);
  index.names.push({
    externalPlayerId: appearance.externalPlayerId,
    playerId: player.id,
    name: player.name,
  });
  if (!appearance.playerName) {
    await prisma.playerIdentityReview.create({
      data: {
        dataSourceId,
        externalPlayerId: appearance.externalPlayerId,
        observedName: player.name,
        candidatePlayerId: player.id,
        status: "UNRESOLVED",
        reason: "missing_name",
      },
    });
  }
  void seasonId;
  void observedAt;
  return player.id;
}
