import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { PrismaClient } from "@football-analytics/database";
import { COMPETITIONS, CURRENT_SEASON, HISTORICAL_SEASONS, competitionKeyFor } from "../strategy/constants.js";
import type { ProviderTeamMapping } from "./identity.js";
import type { FeatureFixture, FeaturePlayer, FeatureSnapshot, SnapshotProvenanceLabel } from "./types.js";

const SEASONS = [...HISTORICAL_SEASONS, CURRENT_SEASON];

export interface LoadedFeatureInputs {
  fixtures: FeatureFixture[];
  seasonTeamIds: Map<string, string[]>;
  mappings: ProviderTeamMapping[];
  snapshots: FeatureSnapshot[];
  datasetVersion: string;
  researchContentChecksum: string;
  pilotPlayers: { earlier: PilotShape[]; later: PilotShape[]; earlierCutoff: string; laterCutoff: string } | null;
}

export interface PilotShape {
  providerPlayerId: string;
  playerName: string;
  requestedCutoff: string;
  appearances: number | null;
  minutesPlayed: number | null;
  goals: number | null;
  assists: number | null;
  yellowCards: number | null;
  redCards: number | null;
  cleanSheets: number | null;
  goalsConceded: number | null;
  lastMatchAt: string | null;
  rawClubTeamId: string | null;
  membershipClassification: string;
  suspectedClubChange: boolean;
}

export async function loadFeatureInputs(prisma: PrismaClient, researchDirectory: string): Promise<LoadedFeatureInputs> {
  const [matches, mappings] = await Promise.all([
    prisma.match.findMany({
      where: {
        season: {
          name: { in: [...SEASONS] },
          competition: { OR: COMPETITIONS.map((competition) => ({ name: competition.name, country: competition.country })) },
        },
      },
      select: {
        id: true,
        kickoffTime: true,
        kickoffPrecision: true,
        status: true,
        homeTeamId: true,
        awayTeamId: true,
        season: { select: { name: true, competition: { select: { name: true, country: true } } } },
      },
      orderBy: [{ kickoffTime: "asc" }, { id: "asc" }],
    }),
    prisma.providerEntityMapping.findMany({
      where: { entityType: "TEAM", dataSource: { identifier: "footystats" }, teamId: { not: null } },
      select: { externalId: true, teamId: true },
    }),
  ]);
  const fixtures: FeatureFixture[] = [];
  const seasonTeamIds = new Map<string, Set<string>>();
  for (const match of matches) {
    const competitionKey = competitionKeyFor(match.season.competition.name, match.season.competition.country);
    if (!competitionKey) {
      continue;
    }
    const fixture: FeatureFixture = {
      competitionKey,
      competitionName: match.season.competition.name,
      seasonName: match.season.name,
      matchId: match.id,
      kickoffTime: match.kickoffTime.toISOString(),
      kickoffPrecision: match.kickoffPrecision,
      status: match.status,
      homeTeamId: match.homeTeamId,
      awayTeamId: match.awayTeamId,
    };
    fixtures.push(fixture);
    const key = `${competitionKey}|${match.season.name}`;
    const teams = seasonTeamIds.get(key) ?? new Set<string>();
    teams.add(match.homeTeamId);
    teams.add(match.awayTeamId);
    seasonTeamIds.set(key, teams);
  }
  const research = await readResearchSnapshots(researchDirectory);
  return {
    fixtures,
    seasonTeamIds: new Map([...seasonTeamIds.entries()].map(([key, teams]) => [key, [...teams]])),
    mappings: mappings.flatMap((mapping) => (mapping.teamId ? [{ providerTeamId: mapping.externalId, teamId: mapping.teamId }] : [])),
    snapshots: research.snapshots,
    datasetVersion: research.datasetVersion,
    researchContentChecksum: research.researchContentChecksum,
    pilotPlayers: research.pilotPlayers,
  };
}

export async function readResearchSnapshots(researchDirectory: string): Promise<{
  snapshots: FeatureSnapshot[];
  datasetVersion: string;
  researchContentChecksum: string;
  pilotPlayers: LoadedFeatureInputs["pilotPlayers"];
}> {
  const manifest = JSON.parse(await readFile(path.join(researchDirectory, "manifest.json"), "utf8")) as {
    datasetVersion?: unknown;
    content?: { checksum?: unknown };
  };
  const snapshots: FeatureSnapshot[] = [];
  const competitionDir = path.join(researchDirectory, "premier-league");
  const seasons = await readdir(competitionDir);
  for (const seasonSlug of seasons) {
    const snapshotDir = path.join(competitionDir, seasonSlug, "snapshots");
    let names: string[];
    try {
      names = (await readdir(snapshotDir)).filter((name) => name.endsWith(".json")).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const parsed = JSON.parse(await readFile(path.join(snapshotDir, name), "utf8")) as unknown;
      snapshots.push(parseSnapshot(parsed));
    }
  }
  snapshots.sort((left, right) => left.requestedCutoff.localeCompare(right.requestedCutoff));
  return {
    snapshots,
    datasetVersion: typeof manifest.datasetVersion === "string" ? manifest.datasetVersion : "unknown",
    researchContentChecksum: typeof manifest.content?.checksum === "string" ? manifest.content.checksum : "",
    pilotPlayers: pilotFromSnapshots(snapshots),
  };
}

function pilotFromSnapshots(snapshots: readonly FeatureSnapshot[]): LoadedFeatureInputs["pilotPlayers"] {
  const season = snapshots.filter((snapshot) => snapshot.competitionKey === "premier-league" && snapshot.seasonName === "2022/2023");
  if (season.length < 2) {
    return null;
  }
  const ordered = [...season].sort((left, right) => left.requestedCutoff.localeCompare(right.requestedCutoff));
  const earlier = ordered[0];
  const later = ordered.at(-1);
  if (!earlier || !later) {
    return null;
  }
  return {
    earlier: earlier.records.map((record) => toPilot(record, earlier)),
    later: later.records.map((record) => toPilot(record, later)),
    earlierCutoff: earlier.requestedCutoff,
    laterCutoff: later.requestedCutoff,
  };
}

function toPilot(record: FeaturePlayer, snapshot: FeatureSnapshot): PilotShape {
  return {
    providerPlayerId: record.providerPlayerId,
    playerName: record.playerName ?? record.providerPlayerId,
    requestedCutoff: snapshot.requestedCutoff,
    appearances: record.appearances,
    minutesPlayed: record.minutesPlayed,
    goals: record.goals,
    assists: record.assists ?? null,
    yellowCards: record.yellowCards ?? null,
    redCards: record.redCards ?? null,
    cleanSheets: record.cleanSheets ?? null,
    goalsConceded: record.goalsConceded ?? null,
    lastMatchAt: record.lastMatchAt,
    rawClubTeamId: record.rawClubTeamId,
    membershipClassification: record.membershipClassification,
    suspectedClubChange: record.suspectedClubChange,
  };
}

function parseSnapshot(parsed: unknown): FeatureSnapshot {
  if (!parsed || typeof parsed !== "object") {
    throw new Error("A research snapshot was not an object.");
  }
  const snapshot = parsed as Record<string, unknown>;
  const records = Array.isArray(snapshot.records) ? snapshot.records : null;
  if (!records || typeof snapshot.requestedCutoff !== "string" || typeof snapshot.competitionKey !== "string" || typeof snapshot.seasonName !== "string") {
    throw new Error("A research snapshot is missing its cutoff, competition, season, or records.");
  }
  const provenance = snapshot.snapshotProvenance;
  if (!isProvenance(provenance)) {
    throw new Error(`Unsupported snapshot provenance ${String(provenance)}.`);
  }
  const population = snapshot.populationClaim;
  if (population !== "COMPLETE" && population !== "DIAGNOSTIC_PARTIAL" && population !== "WITHHELD_INCOMPLETE") {
    throw new Error("A research snapshot has no population claim.");
  }
  const parsedRecords = records.map((record) => parseRecord(record));
  const selectionInstant = provenance === "RECONSTRUCTED_HISTORICAL_SNAPSHOT" ? snapshot.requestedCutoff : stringOrNull(snapshot.firstObservedAt);
  return {
    competitionKey: snapshot.competitionKey,
    competitionName: typeof snapshot.competitionName === "string" ? snapshot.competitionName : snapshot.competitionKey,
    seasonName: snapshot.seasonName,
    requestedCutoff: snapshot.requestedCutoff,
    populationClaim: population,
    snapshotProvenance: provenance,
    publishedAt: stringOrNull(snapshot.publishedAt),
    firstObservedAt: stringOrNull(snapshot.firstObservedAt),
    asOf: snapshot.requestedCutoff,
    selectionInstant,
    clubSpecificStatisticsVerified: false,
    historicalMembershipVerified: parsedRecords.every((record) => record.verifiedDatedMembership),
    sourceChecksums: sourceChecksums(snapshot.sourcePages),
    records: parsedRecords,
  };
}

function parseRecord(record: unknown): FeaturePlayer {
  if (!record || typeof record !== "object") {
    throw new Error("A research player row was not an object.");
  }
  const row = record as Record<string, unknown>;
  const statistics = row.statistics;
  const membership = row.membership;
  if (typeof row.providerPlayerId !== "string" || !statistics || typeof statistics !== "object" || !membership || typeof membership !== "object") {
    throw new Error("A research player row is missing its id, statistics, or membership.");
  }
  const stats = statistics as Record<string, unknown>;
  const club = membership as Record<string, unknown>;
  const classification = club.classification === "OBSERVED_CLUB_IDENTIFIER" ? "OBSERVED_CLUB_IDENTIFIER" : "UNRESOLVED_MEMBERSHIP";
  return {
    providerPlayerId: row.providerPlayerId,
    playerName: typeof row.playerName === "string" ? row.playerName : row.providerPlayerId,
    providerTeamId: typeof row.providerTeamId === "string" ? row.providerTeamId : null,
    rawClubTeamId: typeof club.rawClubTeamId === "string" ? club.rawClubTeamId : null,
    membershipClassification: classification,
    suspectedClubChange: club.suspectedClubChange === true,
    verifiedDatedMembership: club.verifiedDatedMembership === true,
    goals: statistic(stats.goals),
    minutesPlayed: statistic(stats.minutesPlayed),
    appearances: statistic(stats.appearances),
    assists: statistic(stats.assists),
    yellowCards: statistic(stats.yellowCards),
    redCards: statistic(stats.redCards),
    cleanSheets: statistic(stats.cleanSheets),
    goalsConceded: statistic(stats.goalsConceded),
    lastMatchAt: typeof stats.lastMatchAt === "string" ? stats.lastMatchAt : null,
    goalsInvalid: invalidNumber(stats.goals),
    minutesInvalid: invalidNumber(stats.minutesPlayed),
  };
}

function statistic(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function invalidNumber(value: unknown): boolean {
  return value !== null && value !== undefined && (typeof value !== "number" || !Number.isFinite(value));
}

function sourceChecksums(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const checksums: string[] = [];
  for (const page of value) {
    if (page && typeof page === "object" && typeof (page as { checksum?: unknown }).checksum === "string") {
      checksums.push((page as { checksum: string }).checksum);
    }
  }
  return checksums;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function isProvenance(value: unknown): value is SnapshotProvenanceLabel {
  return value === "VERIFIED_HISTORICAL_SNAPSHOT" || value === "RECONSTRUCTED_HISTORICAL_SNAPSHOT" || value === "CURRENT_OBSERVATION" || value === "UNKNOWN_PROVENANCE";
}
