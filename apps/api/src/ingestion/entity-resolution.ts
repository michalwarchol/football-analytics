import type { Prisma, PrismaClient } from "@football-analytics/database";

export const TEAM_CATEGORIES = ["SENIOR", "YOUTH", "WOMEN", "NATIONAL", "OTHER"] as const;
export type TeamCategory = (typeof TEAM_CATEGORIES)[number];

export interface TeamIdentity {
  name: string;
  country: string | null;
  category: TeamCategory | null;
  competitionId: string | null;
}

export interface TeamCandidate {
  teamId: string;
  name: string;
  country: string | null;
  category: TeamCategory | null;
  playedInCompetition: boolean;
}

export type TeamResolutionDecision =
  | { type: "inspect" }
  | { type: "create" }
  | { type: "link"; teamId: string };

export interface TeamResolutionResult {
  status: "resolved" | "created" | "linked" | "suggestion" | "ambiguous" | "none" | "conflict" | "not_found";
  teamId: string | null;
  message: string;
  candidates: TeamCandidate[];
}

type Db = PrismaClient | Prisma.TransactionClient;

export function normalizeIdentityText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Exact normalized names only. A similar name is not a candidate and is never linked automatically.
 * Country or category excludes a row when both sides have a value and they differ.
 */
export function selectLinkCandidates(
  input: TeamIdentity,
  teams: TeamCandidate[],
): { status: "none" | "suggestion" | "ambiguous"; candidates: TeamCandidate[] } {
  const name = normalizeIdentityText(input.name);
  const compatible = teams.filter((team) => {
    if (normalizeIdentityText(team.name) !== name) {
      return false;
    }
    if (input.country && team.country && normalizeIdentityText(input.country) !== normalizeIdentityText(team.country)) {
      return false;
    }
    if (input.category && team.category && input.category !== team.category) {
      return false;
    }
    return true;
  });
  const ranked = [...compatible].sort((left, right) => Number(right.playedInCompetition) - Number(left.playedInCompetition));
  if (ranked.length === 0) {
    return { status: "none", candidates: [] };
  }
  if (ranked.length === 1) {
    return { status: "suggestion", candidates: ranked };
  }
  return { status: "ambiguous", candidates: ranked };
}

export async function resolveTeamMapping(
  prisma: PrismaClient,
  input: {
    dataSourceId: string;
    externalId: string;
    team: TeamIdentity;
    decision: TeamResolutionDecision;
  },
): Promise<TeamResolutionResult> {
  const externalId = input.externalId.trim();
  if (!externalId || !input.team.name.trim()) {
    return {
      status: "not_found",
      teamId: null,
      message: "Provider external id and team name are required",
      candidates: [],
    };
  }
  return prisma.$transaction((tx) => resolveInTransaction(tx, { ...input, externalId }));
}

async function resolveInTransaction(
  tx: Db,
  input: {
    dataSourceId: string;
    externalId: string;
    team: TeamIdentity;
    decision: TeamResolutionDecision;
  },
): Promise<TeamResolutionResult> {
  const source = await tx.dataSource.findUnique({ where: { id: input.dataSourceId } });
  if (!source) {
    return { status: "not_found", teamId: null, message: "Data source was not found", candidates: [] };
  }
  const existing = await tx.providerEntityMapping.findUnique({
    where: {
      dataSourceId_entityType_externalId: {
        dataSourceId: input.dataSourceId,
        entityType: "TEAM",
        externalId: input.externalId,
      },
    },
  });
  if (existing?.teamId) {
    if (input.decision.type === "link" && input.decision.teamId !== existing.teamId) {
      return {
        status: "conflict",
        teamId: existing.teamId,
        message: `Provider id ${input.externalId} is already mapped to team ${existing.teamId}`,
        candidates: [],
      };
    }
    return {
      status: "resolved",
      teamId: existing.teamId,
      message: "Provider id is already mapped. The canonical team id was kept.",
      candidates: [],
    };
  }

  if (input.decision.type === "link") {
    const team = await tx.team.findUnique({ where: { id: input.decision.teamId } });
    if (!team) {
      return { status: "not_found", teamId: null, message: "Target team was not found", candidates: [] };
    }
    await tx.providerEntityMapping.create({
      data: {
        dataSourceId: input.dataSourceId,
        entityType: "TEAM",
        externalId: input.externalId,
        teamId: team.id,
      },
    });
    return {
      status: "linked",
      teamId: team.id,
      message: "Provider id was linked to the existing team",
      candidates: [],
    };
  }

  const candidates = await findCandidates(tx, input.team);
  if (input.decision.type === "inspect") {
    const selected = selectLinkCandidates(input.team, candidates);
    return {
      status: selected.status,
      teamId: selected.status === "suggestion" ? (selected.candidates[0]?.teamId ?? null) : null,
      message:
        selected.status === "suggestion"
          ? "One exact team match was found. Pass an explicit link decision to use it."
          : selected.status === "ambiguous"
            ? "More than one exact team match was found. Choose a team id manually."
            : "No exact team match was found. Similar names are not linked automatically.",
      candidates: selected.candidates,
    };
  }

  const created = await tx.team.create({
    data: {
      name: input.team.name.trim(),
      country: input.team.country,
      category: input.team.category,
    },
  });
  await tx.providerEntityMapping.create({
    data: {
      dataSourceId: input.dataSourceId,
      entityType: "TEAM",
      externalId: input.externalId,
      teamId: created.id,
    },
  });
  return {
    status: "created",
    teamId: created.id,
    message: "A new canonical team was created. Name similarity was not used.",
    candidates: [],
  };
}

async function findCandidates(tx: Db, team: TeamIdentity): Promise<TeamCandidate[]> {
  const rows = await tx.team.findMany({
    where: { name: { equals: team.name.trim(), mode: "insensitive" } },
  });
  const played = new Set<string>();
  if (team.competitionId && rows.length > 0) {
    const matches = await tx.match.findMany({
      where: {
        season: { competitionId: team.competitionId },
        OR: [
          { homeTeamId: { in: rows.map((row) => row.id) } },
          { awayTeamId: { in: rows.map((row) => row.id) } },
        ],
      },
      select: { homeTeamId: true, awayTeamId: true },
    });
    for (const match of matches) {
      played.add(match.homeTeamId);
      played.add(match.awayTeamId);
    }
  }
  return rows.map((row) => ({
    teamId: row.id,
    name: row.name,
    country: row.country,
    category: row.category,
    playedInCompetition: played.has(row.id),
  }));
}
