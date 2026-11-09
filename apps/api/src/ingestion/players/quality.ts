import type { PlayerSnapshotProvenance } from "./provenance.js";
import { snapshotContainsLaterMatch } from "./provenance.js";

export type QualityStatus = "PASS" | "WARNING" | "FAIL" | "NOT_TESTED";

export interface QualityCheck {
  id: string;
  status: QualityStatus;
  count: number;
  examples: string[];
}

export interface QualityPlayer {
  externalPlayerId: string;
  seasonExternalId: string;
  teamKey: string;
  position: string | null;
  appearances: number | null;
  minutesPlayed: number | null;
  goals: number | null;
  duplicateIdentity: boolean;
  duplicateSeasonRecord: boolean;
  teamResolution: "MAPPED" | "UNRESOLVED" | "AMBIGUOUS";
  membershipAmbiguous: boolean;
  inconsistentTeam: boolean;
  suspiciousTransferAfterCutoff: boolean;
  issues: string[];
}

export interface QualitySnapshot {
  externalPlayerId: string;
  seasonExternalId: string;
  provenance: PlayerSnapshotProvenance;
  firstObservedAt: string;
  requestedCutoff: string | null;
  lastMatchAt: string | null;
  duplicateObservation: boolean;
  paginationIncomplete: boolean;
  providerSeasonMissing: boolean;
  schemaIssue: string | null;
}

export function assessPlayerQuality(input: {
  players: QualityPlayer[];
  snapshots: QualitySnapshot[];
  tested: {
    pagination: boolean;
    schema: boolean;
    leakage: boolean;
  };
}): QualityCheck[] {
  const players = input.players;
  const snapshots = input.snapshots;
  return [
    check("duplicate_player_ids", players.filter((player) => player.duplicateIdentity), (player) => player.externalPlayerId),
    check("duplicate_player_season_records", players.filter((player) => player.duplicateSeasonRecord), (player) => `${player.externalPlayerId}:${player.seasonExternalId}`),
    check("invalid_team_mappings", players.filter((player) => player.teamResolution === "UNRESOLVED"), (player) => player.externalPlayerId),
    check("ambiguous_memberships", players.filter((player) => player.membershipAmbiguous || player.teamResolution === "AMBIGUOUS"), (player) => player.externalPlayerId),
    warningOrPass("missing_position", players.filter((player) => !player.position), (player) => player.externalPlayerId),
    warningOrPass("missing_appearances", players.filter((player) => player.appearances === null), (player) => player.externalPlayerId),
    check("negative_minutes", players.filter((player) => player.issues.some((issue) => issue.startsWith("negative_value:minutes"))), (player) => player.externalPlayerId),
    check("implausible_minutes", players.filter((player) => (player.minutesPlayed ?? 0) > 60 * 90), (player) => player.externalPlayerId),
    check("negative_goals", players.filter((player) => player.issues.some((issue) => issue === "negative_value:goals_overall")), (player) => player.externalPlayerId),
    check("invalid_statistical_units", players.filter((player) => player.issues.some((issue) => issue.startsWith("non_integer:") || issue.startsWith("invalid_number:"))), (player) => player.externalPlayerId),
    check("invalid_timestamps", snapshots.filter((snapshot) => snapshot.requestedCutoff !== null && Number.isNaN(Date.parse(snapshot.requestedCutoff))), (snapshot) => snapshot.externalPlayerId),
    check(
      "incorrect_chronological_ordering",
      snapshots.filter((snapshot) => snapshot.requestedCutoff !== null && snapshot.lastMatchAt !== null && Date.parse(snapshot.lastMatchAt) > Date.parse(snapshot.requestedCutoff)),
      (snapshot) => snapshot.externalPlayerId,
    ),
    leakageCheck(snapshots, input.tested.leakage),
    check("missing_provider_season_identifiers", snapshots.filter((snapshot) => snapshot.providerSeasonMissing), (snapshot) => snapshot.seasonExternalId),
    input.tested.pagination
      ? check("incomplete_pagination", snapshots.filter((snapshot) => snapshot.paginationIncomplete), (snapshot) => snapshot.seasonExternalId)
      : notTested("incomplete_pagination"),
    check("duplicate_raw_observations", snapshots.filter((snapshot) => snapshot.duplicateObservation), (snapshot) => snapshot.externalPlayerId),
    check(
      "historical_snapshot_after_alleged_cutoff",
      snapshots.filter(
        (snapshot) =>
          snapshot.provenance === "VERIFIED_HISTORICAL_SNAPSHOT" &&
          snapshot.requestedCutoff !== null &&
          Date.parse(snapshot.firstObservedAt) > Date.parse(snapshot.requestedCutoff) &&
          snapshot.lastMatchAt !== null &&
          Date.parse(snapshot.lastMatchAt) > Date.parse(snapshot.requestedCutoff),
      ),
      (snapshot) => snapshot.externalPlayerId,
    ),
    check("suspicious_post_cutoff_transfers", players.filter((player) => player.suspiciousTransferAfterCutoff), (player) => player.externalPlayerId),
    check("inconsistent_team_associations", players.filter((player) => player.inconsistentTeam), (player) => player.externalPlayerId),
    input.tested.schema
      ? check("provider_schema_changes", snapshots.filter((snapshot) => snapshot.schemaIssue), (snapshot) => snapshot.schemaIssue ?? snapshot.externalPlayerId)
      : notTested("provider_schema_changes"),
  ];
}

function leakageCheck(snapshots: QualitySnapshot[], tested: boolean): QualityCheck {
  if (!tested) {
    return notTested("future_data_leakage");
  }
  const failing = snapshots.filter((snapshot) =>
    snapshotContainsLaterMatch({
      lastMatchAt: snapshot.lastMatchAt ? new Date(snapshot.lastMatchAt) : null,
      requestedCutoff: snapshot.requestedCutoff ? new Date(snapshot.requestedCutoff) : null,
    }),
  );
  return {
    id: "future_data_leakage",
    status: failing.length > 0 ? "FAIL" : "PASS",
    count: failing.length,
    examples: unique(failing.map((snapshot) => snapshot.externalPlayerId)).slice(0, 20),
  };
}

function check<T>(id: string, rows: T[], example: (row: T) => string): QualityCheck {
  return {
    id,
    status: rows.length > 0 ? "FAIL" : "PASS",
    count: rows.length,
    examples: unique(rows.map(example)).slice(0, 20),
  };
}

function warningOrPass<T>(id: string, rows: T[], example: (row: T) => string): QualityCheck {
  return {
    id,
    status: rows.length > 0 ? "WARNING" : "PASS",
    count: rows.length,
    examples: unique(rows.map(example)).slice(0, 20),
  };
}

function notTested(id: string): QualityCheck {
  return { id, status: "NOT_TESTED", count: 0, examples: [] };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
