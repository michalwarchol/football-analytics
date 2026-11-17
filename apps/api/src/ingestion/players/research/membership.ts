import type { ClubIdentifierChange, MembershipProjection, ResearchPlayerRecord } from "./schema.js";

/**
 * Production `teamIdentifier` keeps club id 0 as the string "0" and maps only -1 to null.
 * This projection does not change that normalizer. It records 0 as unresolved membership
 * because the provider documentation does not define 0 as a club, and the 2022/2023
 * comparison shows 0 later becoming a nonzero club id without a dated transfer.
 */
export function rawIdentifier(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function projectMembership(input: {
  rawClubTeamId: string | null;
  rawLoanTeamId: string | null;
  normalizedClubTeamId: string | null;
  normalizedLoanTeamId: string | null;
}): MembershipProjection {
  if (input.rawClubTeamId === "0") {
    return {
      rawClubTeamId: "0",
      rawLoanTeamId: input.rawLoanTeamId,
      normalizedClubTeamId: input.normalizedClubTeamId,
      normalizedLoanTeamId: input.normalizedLoanTeamId,
      classification: "UNRESOLVED_MEMBERSHIP",
      unresolvedReason: "PROVIDER_CLUB_ID_ZERO",
      providerTeamIdMeaning: "UNRESOLVED",
      verifiedDatedMembership: false,
      verifiedTransfer: false,
      suspectedClubChange: false,
      note: "Provider club id 0 is preserved for audit and is not a verified club. Production mapping is unchanged. This is not a transfer.",
    };
  }
  if (input.rawClubTeamId === null) {
    return {
      rawClubTeamId: null,
      rawLoanTeamId: input.rawLoanTeamId,
      normalizedClubTeamId: input.normalizedClubTeamId,
      normalizedLoanTeamId: input.normalizedLoanTeamId,
      classification: "UNRESOLVED_MEMBERSHIP",
      unresolvedReason: "MISSING_CLUB_ID",
      providerTeamIdMeaning: "UNRESOLVED",
      verifiedDatedMembership: false,
      verifiedTransfer: false,
      suspectedClubChange: false,
      note: "The snapshot did not contain a club id. Missing club information is not a confirmed transfer.",
    };
  }
  return {
    rawClubTeamId: input.rawClubTeamId,
    rawLoanTeamId: input.rawLoanTeamId,
    normalizedClubTeamId: input.normalizedClubTeamId,
    normalizedLoanTeamId: input.normalizedLoanTeamId,
    classification: "OBSERVED_CLUB_IDENTIFIER",
    unresolvedReason: null,
    providerTeamIdMeaning: "OBSERVED_SNAPSHOT_IDENTIFIER",
    verifiedDatedMembership: false,
    verifiedTransfer: false,
    suspectedClubChange: false,
    note: "The club id was observed on this snapshot. It is not a dated membership and it is not a verified transfer.",
  };
}

export function providerTeamId(membership: MembershipProjection): string | null {
  return membership.classification === "OBSERVED_CLUB_IDENTIFIER" ? membership.normalizedClubTeamId : null;
}

export function clubIdentifierChanges(input: {
  earlier: ResearchPlayerRecord[];
  later: ResearchPlayerRecord[];
  earlierCutoff: string;
  laterCutoff: string;
}): ClubIdentifierChange[] {
  const laterById = new Map(input.later.map((record) => [record.providerPlayerId, record]));
  const changes: ClubIdentifierChange[] = [];
  for (const record of input.earlier) {
    const match = laterById.get(record.providerPlayerId);
    if (!match || record.membership.rawClubTeamId === match.membership.rawClubTeamId) {
      continue;
    }
    const earlierId = record.membership.rawClubTeamId;
    const laterId = match.membership.rawClubTeamId;
    if (earlierId === null || laterId === null) {
      continue;
    }
    if (earlierId === "0" || laterId === "0") {
      changes.push({
        providerPlayerId: record.providerPlayerId,
        earlierRawClubId: earlierId,
        laterRawClubId: laterId,
        earlierCutoff: input.earlierCutoff,
        laterCutoff: input.laterCutoff,
        verifiedTransfer: false,
        classification: "UNRESOLVED_CLUB_ID_LATER_OBSERVED",
        note: "A provider club id of 0 changed relative to another snapshot. No transfer date was inferred.",
      });
      continue;
    }
    changes.push({
      providerPlayerId: record.providerPlayerId,
      earlierRawClubId: earlierId,
      laterRawClubId: laterId,
      earlierCutoff: input.earlierCutoff,
      laterCutoff: input.laterCutoff,
      verifiedTransfer: false,
      classification: "SUSPECTED_CLUB_CHANGE",
      note: "Two nonzero club ids differ between reconstructed snapshots. This is not a verified transfer and it has no transfer date.",
    });
  }
  return changes.sort((left, right) => left.providerPlayerId.localeCompare(right.providerPlayerId));
}

export function applySuspectedClubChanges(records: ResearchPlayerRecord[], changes: ClubIdentifierChange[]): void {
  const suspected = new Set(
    changes.filter((change) => change.classification === "SUSPECTED_CLUB_CHANGE").map((change) => change.providerPlayerId),
  );
  for (const record of records) {
    if (suspected.has(record.providerPlayerId) && record.membership.classification === "OBSERVED_CLUB_IDENTIFIER") {
      record.membership.suspectedClubChange = true;
    }
  }
}
