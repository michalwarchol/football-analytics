import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@football-analytics/database";
import { normalizeIdentityText } from "./entity-resolution.js";
import { stableStringify } from "./quality.js";
import type { IngestionResult, NormalizedDataset, NormalizedMatch, ValidationIssue } from "./types.js";

type Tx = Prisma.TransactionClient;

export async function persistNormalizedDataset(
  prisma: PrismaClient,
  dataset: NormalizedDataset,
): Promise<IngestionResult> {
  const issues: ValidationIssue[] = [...dataset.issues];
  const source = await prisma.dataSource.upsert({
    where: { identifier: dataset.source.identifier },
    update: { name: dataset.source.name },
    create: {
      identifier: dataset.source.identifier,
      name: dataset.source.name,
      description: dataset.source.description ?? null,
    },
  });

  const run = await prisma.dataIngestionRun.create({
    data: {
      dataSourceId: source.id,
      status: "RUNNING",
    },
  });

  let insertedRecords = 0;
  let updatedRecords = 0;
  let skippedRecords = 0;
  let failedRecords = dataset.rejectedRecords;

  try {
    const competitionId = await upsertCompetition(prisma, source.id, dataset);
    const seasonId = await upsertSeason(prisma, source.id, competitionId, dataset);
    const teamIds = new Map<string, string>();
    for (const team of dataset.teams) {
      const teamId = await upsertTeam(prisma, source.id, team);
      teamIds.set(team.externalId, teamId);
    }

    for (const match of dataset.matches) {
      try {
        const outcome = await prisma.$transaction((tx) =>
          persistMatch(tx, {
            dataSourceId: source.id,
            seasonId,
            teamIds,
            match,
            issues,
          }),
        );
        if (outcome === "inserted") {
          insertedRecords += 1;
        } else if (outcome === "updated") {
          updatedRecords += 1;
        } else {
          skippedRecords += 1;
        }
      } catch (error) {
        failedRecords += 1;
        issues.push({
          code: "invalid_record",
          message: error instanceof Error ? error.message : "Match persistence failed",
          externalId: match.externalId,
        });
      }
    }

    const processedRecords = dataset.matches.length + dataset.rejectedRecords;
    const status = resolveStatus(processedRecords, failedRecords, insertedRecords + updatedRecords + skippedRecords);
    await prisma.dataIngestionRun.update({
      where: { id: run.id },
      data: {
        status,
        completedAt: new Date(),
        processedRecords,
        insertedRecords,
        updatedRecords,
        skippedRecords,
        failedRecords,
        summary: { issues } as unknown as Prisma.InputJsonValue,
      },
    });
    return {
      runId: run.id,
      status,
      processedRecords,
      insertedRecords,
      updatedRecords,
      skippedRecords,
      failedRecords,
      issues,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Ingestion failed";
    await prisma.dataIngestionRun.update({
      where: { id: run.id },
      data: {
        status: "FAILED",
        completedAt: new Date(),
        processedRecords: dataset.matches.length + dataset.rejectedRecords,
        insertedRecords,
        updatedRecords,
        skippedRecords,
        failedRecords: failedRecords + dataset.matches.length,
        errorMessage: message,
        summary: { issues } as unknown as Prisma.InputJsonValue,
      },
    });
    return {
      runId: run.id,
      status: "FAILED",
      processedRecords: dataset.matches.length + dataset.rejectedRecords,
      insertedRecords,
      updatedRecords,
      skippedRecords,
      failedRecords: failedRecords + dataset.matches.length,
      issues: [...issues, { code: "invalid_record", message }],
    };
  }
}

function resolveStatus(
  processedRecords: number,
  failedRecords: number,
  storedOrSkipped: number,
): "SUCCEEDED" | "FAILED" | "PARTIAL" {
  if (failedRecords === 0) {
    return "SUCCEEDED";
  }
  if (storedOrSkipped === 0 && processedRecords > 0) {
    return "FAILED";
  }
  return "PARTIAL";
}

async function upsertCompetition(
  prisma: PrismaClient,
  dataSourceId: string,
  dataset: NormalizedDataset,
): Promise<string> {
  const mapped = await findMappedId(prisma, dataSourceId, "COMPETITION", dataset.competition.externalId, "competitionId");
  if (mapped) {
    if (dataset.competition.category) {
      const current = await prisma.competition.findUnique({ where: { id: mapped } });
      if (current && current.category === null) {
        await prisma.competition.update({
          where: { id: mapped },
          data: { category: dataset.competition.category },
        });
      }
    }
    return mapped;
  }
  const existing = await prisma.competition.findUnique({
    where: {
      name_country_type: {
        name: dataset.competition.name,
        country: dataset.competition.country,
        type: dataset.competition.type,
      },
    },
  });
  const competition =
    existing ??
    (await prisma.competition.create({
      data: {
        name: dataset.competition.name,
        country: dataset.competition.country,
        type: dataset.competition.type,
        ...(dataset.competition.category ? { category: dataset.competition.category } : {}),
      },
    }));
  if (existing && dataset.competition.category && existing.category === null) {
    await prisma.competition.update({
      where: { id: existing.id },
      data: { category: dataset.competition.category },
    });
  }
  await prisma.providerEntityMapping.create({
    data: {
      dataSourceId,
      entityType: "COMPETITION",
      externalId: dataset.competition.externalId,
      competitionId: competition.id,
    },
  });
  return competition.id;
}

async function upsertSeason(
  prisma: PrismaClient,
  dataSourceId: string,
  competitionId: string,
  dataset: NormalizedDataset,
): Promise<string> {
  const mapped = await findMappedId(prisma, dataSourceId, "SEASON", dataset.season.externalId, "seasonId");
  const startDate = parseOptionalDate(dataset.season.startDate);
  const endDate = parseOptionalDate(dataset.season.endDate);
  if (mapped) {
    const current = await prisma.season.findUniqueOrThrow({ where: { id: mapped } });
    await prisma.season.update({
      where: { id: mapped },
      data: {
        ...(startDate && !current.startDate ? { startDate } : {}),
        ...(endDate && !current.endDate ? { endDate } : {}),
      },
    });
    return mapped;
  }
  const existing = await prisma.season.findUnique({
    where: { competitionId_name: { competitionId, name: dataset.season.name } },
  });
  const season =
    existing ??
    (await prisma.season.create({
      data: {
        competitionId,
        name: dataset.season.name,
        startDate,
        endDate,
      },
    }));
  if (existing && ((startDate && !existing.startDate) || (endDate && !existing.endDate))) {
    await prisma.season.update({
      where: { id: existing.id },
      data: {
        ...(startDate && !existing.startDate ? { startDate } : {}),
        ...(endDate && !existing.endDate ? { endDate } : {}),
      },
    });
  }
  await prisma.providerEntityMapping.create({
    data: {
      dataSourceId,
      entityType: "SEASON",
      externalId: dataset.season.externalId,
      seasonId: season.id,
    },
  });
  return season.id;
}

async function upsertTeam(
  prisma: PrismaClient,
  dataSourceId: string,
  team: NormalizedDataset["teams"][number],
): Promise<string> {
  const mapped = await findMappedId(prisma, dataSourceId, "TEAM", team.externalId, "teamId");
  if (mapped) {
    const current = await prisma.team.findUniqueOrThrow({ where: { id: mapped } });
    const sameName = normalizeIdentityText(current.name) === normalizeIdentityText(team.name);
    if (!sameName) {
      await recordTeamMappingReview(prisma, {
        dataSourceId,
        externalId: team.externalId,
        observedName: team.name,
        candidateTeamId: mapped,
        status: "CONFLICT",
        reason: `Provider id ${team.externalId} is already mapped to "${current.name}". The incoming name "${team.name}" was not applied and the clubs were not merged.`,
      });
    }
    await prisma.team.update({
      where: { id: mapped },
      data: {
        ...(sameName ? { name: team.name } : {}),
        ...(team.shortName ? { shortName: team.shortName } : {}),
        ...(team.country ? { country: team.country } : {}),
        ...(team.foundedYear != null ? { foundedYear: team.foundedYear } : {}),
      },
    });
    return mapped;
  }
  const sameNameTeams = await prisma.team.findMany({
    where: { name: { equals: team.name.trim(), mode: "insensitive" } },
    select: { id: true, name: true },
  });
  const created = await prisma.team.create({
    data: {
      name: team.name,
      shortName: team.shortName,
      country: team.country,
      foundedYear: team.foundedYear,
    },
  });
  if (sameNameTeams.length > 0) {
    await recordTeamMappingReview(prisma, {
      dataSourceId,
      externalId: team.externalId,
      observedName: team.name,
      candidateTeamId: sameNameTeams.length === 1 ? sameNameTeams[0]!.id : null,
      status: "PENDING",
      reason:
        sameNameTeams.length === 1
          ? `Provider id ${team.externalId} has the same normalized name as team ${sameNameTeams[0]!.id}. It was not linked automatically.`
          : `Provider id ${team.externalId} matches ${sameNameTeams.length} existing team names. None was linked automatically.`,
    });
  }
  await prisma.providerEntityMapping.create({
    data: {
      dataSourceId,
      entityType: "TEAM",
      externalId: team.externalId,
      teamId: created.id,
    },
  });
  return created.id;
}

async function persistMatch(
  tx: Tx,
  input: {
    dataSourceId: string;
    seasonId: string;
    teamIds: Map<string, string>;
    match: NormalizedMatch;
    issues: ValidationIssue[];
  },
): Promise<"inserted" | "updated" | "skipped"> {
  const homeTeamId = input.teamIds.get(input.match.homeTeamExternalId);
  const awayTeamId = input.teamIds.get(input.match.awayTeamExternalId);
  if (!homeTeamId || !awayTeamId) {
    throw new Error("Match references a team that was not normalized");
  }
  if (homeTeamId === awayTeamId) {
    throw new Error("Home and away teams resolve to the same internal id");
  }

  const kickoffTime = new Date(input.match.kickoffTime);
  let matchId = await findMappedId(tx, input.dataSourceId, "MATCH", input.match.externalId, "matchId");
  let outcome: "inserted" | "updated" | "skipped" = "skipped";
  const fixtureIdentity = {
    seasonId: input.seasonId,
    homeTeamId,
    awayTeamId,
    fixtureKey: input.match.fixtureKey ?? "",
  };
  const scoreFields = matchScoreFields(input.match);

  if (!matchId) {
    const sameFixture = await tx.match.findUnique({
      where: { seasonId_homeTeamId_awayTeamId_fixtureKey: fixtureIdentity },
    });
    if (sameFixture) {
      matchId = sameFixture.id;
      await tx.providerEntityMapping.create({
        data: {
          dataSourceId: input.dataSourceId,
          entityType: "MATCH",
          externalId: input.match.externalId,
          matchId,
        },
      });
      outcome = "updated";
    }
  }

  if (!matchId) {
    try {
      const created = await tx.match.create({
        data: {
          ...fixtureIdentity,
          kickoffTime,
          kickoffPrecision: input.match.kickoffPrecision,
          status: input.match.status,
          homeGoals: input.match.homeGoals,
          awayGoals: input.match.awayGoals,
          venue: input.match.venue,
          round: input.match.round,
          ...scoreFields,
        },
      });
      matchId = created.id;
      outcome = "inserted";
      await tx.providerEntityMapping.create({
        data: {
          dataSourceId: input.dataSourceId,
          entityType: "MATCH",
          externalId: input.match.externalId,
          matchId,
        },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      const existing = await tx.match.findUnique({
        where: { seasonId_homeTeamId_awayTeamId_fixtureKey: fixtureIdentity },
      });
      if (!existing) {
        throw error;
      }
      matchId = existing.id;
      await tx.providerEntityMapping.create({
        data: {
          dataSourceId: input.dataSourceId,
          entityType: "MATCH",
          externalId: input.match.externalId,
          matchId,
        },
      });
      outcome = "updated";
    }
  } else {
    const current = await tx.match.findUniqueOrThrow({ where: { id: matchId } });
    const keepVerifiedKickoff = current.kickoffPrecision === "INSTANT" && input.match.kickoffPrecision !== "INSTANT";
    const nextKickoff = keepVerifiedKickoff ? current.kickoffTime : kickoffTime;
    const nextPrecision = keepVerifiedKickoff ? current.kickoffPrecision : input.match.kickoffPrecision;
    const changed =
      current.status !== input.match.status ||
      current.homeGoals !== input.match.homeGoals ||
      current.awayGoals !== input.match.awayGoals ||
      current.venue !== input.match.venue ||
      current.round !== input.match.round ||
      current.kickoffPrecision !== nextPrecision ||
      current.kickoffTime.toISOString() !== nextKickoff.toISOString() ||
      current.homeTeamId !== homeTeamId ||
      current.awayTeamId !== awayTeamId ||
      current.seasonId !== input.seasonId ||
      current.scoreSemantics !== (scoreFields.scoreSemantics ?? null) ||
      current.reportedHomeGoals !== (scoreFields.reportedHomeGoals ?? null) ||
      current.reportedAwayGoals !== (scoreFields.reportedAwayGoals ?? null) ||
      current.neutralVenue !== (scoreFields.neutralVenue ?? null) ||
      current.noHomeAway !== (scoreFields.noHomeAway ?? null);
    if (changed) {
      await tx.match.update({
        where: { id: matchId },
        data: {
          status: input.match.status,
          homeGoals: input.match.homeGoals,
          awayGoals: input.match.awayGoals,
          venue: input.match.venue,
          round: input.match.round,
          kickoffPrecision: nextPrecision,
          kickoffTime: nextKickoff,
          homeTeamId,
          awayTeamId,
          seasonId: input.seasonId,
          ...scoreFields,
        },
      });
      outcome = "updated";
    }
  }

  const statsChanged = await syncStatistics(tx, matchId, input.dataSourceId, input);
  if (input.match.status !== "FINISHED" && input.match.status !== "LIVE") {
    await clearUnplayedPlaceholderStatistics(tx, matchId);
  }
  const observedAt = new Date(input.match.raw.fetchedAt);
  await insertOdds(tx, matchId, input.dataSourceId, input.match, observedAt, input.issues);
  await insertSnapshots(tx, input.dataSourceId, input.seasonId, input.teamIds, input.match, input.issues);
  await insertRaw(tx, input.dataSourceId, input.match);
  const stored = await tx.match.findUniqueOrThrow({ where: { id: matchId } });
  await insertMatchObservation(tx, {
    matchId,
    dataSourceId: input.dataSourceId,
    eventTime: stored.kickoffTime,
    publishedAt: parseOptionalDate(input.match.raw.sourceUpdatedAt),
    fetchedAt: new Date(input.match.raw.fetchedAt),
    status: stored.status,
    homeGoals: stored.homeGoals,
    awayGoals: stored.awayGoals,
    scoreSemantics: stored.scoreSemantics,
    kickoffPrecision: stored.kickoffPrecision,
    rawChecksum: input.match.raw.checksum,
  });

  if (outcome === "skipped" && statsChanged) {
    return "updated";
  }
  return outcome;
}

async function syncStatistics(
  tx: Tx,
  matchId: string,
  dataSourceId: string,
  input: { match: NormalizedMatch; teamIds: Map<string, string> },
): Promise<boolean> {
  const fixture = await tx.match.findUniqueOrThrow({
    where: { id: matchId },
    select: { homeTeamId: true, awayTeamId: true },
  });
  let changed = false;
  for (const stat of input.match.statistics) {
    const teamId = input.teamIds.get(stat.teamExternalId);
    if (!teamId) {
      throw new Error(`Statistics reference unknown team ${stat.teamExternalId}`);
    }
    if (teamId !== fixture.homeTeamId && teamId !== fixture.awayTeamId) {
      throw new Error(`Statistics team ${stat.teamExternalId} is not playing in this match`);
    }
    const existing = await tx.matchStatistics.findUnique({
      where: { matchId_teamId_dataSourceId: { matchId, teamId, dataSourceId } },
    });
    const data = {
      possession: stat.possession,
      shots: stat.shots,
      shotsOnTarget: stat.shotsOnTarget,
      corners: stat.corners,
      fouls: stat.fouls,
      yellowCards: stat.yellowCards,
      redCards: stat.redCards,
      xG: stat.xG,
      xGA: stat.xGA,
      additionalMetrics: stat.additionalMetrics ?? Prisma.DbNull,
    };
    if (!existing) {
      await tx.matchStatistics.create({ data: { matchId, teamId, dataSourceId, ...data } });
      changed = true;
      continue;
    }
    const same =
      sameDecimal(existing.possession, stat.possession) &&
      existing.shots === stat.shots &&
      existing.shotsOnTarget === stat.shotsOnTarget &&
      existing.corners === stat.corners &&
      existing.fouls === stat.fouls &&
      existing.yellowCards === stat.yellowCards &&
      existing.redCards === stat.redCards &&
      sameDecimal(existing.xG, stat.xG) &&
      sameDecimal(existing.xGA, stat.xGA) &&
      stableJson(existing.additionalMetrics) === stableJson(stat.additionalMetrics);
    if (!same) {
      await tx.matchStatistics.update({ where: { id: existing.id }, data });
      changed = true;
    }
  }
  return changed;
}

async function clearUnplayedPlaceholderStatistics(tx: Tx, matchId: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE "MatchStatistics"
    SET "xG" = NULL, "xGA" = NULL
    WHERE "matchId" = ${matchId}::uuid
      AND shots IS NULL
      AND "shotsOnTarget" IS NULL
      AND "xG" = 0
      AND "xGA" = 0
  `;
}

async function insertOdds(
  tx: Tx,
  matchId: string,
  dataSourceId: string,
  match: NormalizedMatch,
  observedAt: Date,
  issues: ValidationIssue[],
): Promise<void> {
  for (const odds of match.odds) {
    if (!odds.bookmaker.trim() || !odds.market.trim() || !odds.selection.trim()) {
      issues.push({
        code: "invalid_odds",
        message: "Bookmaker, market, and selection are required",
        externalId: match.externalId,
      });
      continue;
    }
    if (odds.market === "totals" && odds.line === null) {
      issues.push({
        code: "invalid_odds",
        message: "A totals price requires a market line",
        externalId: match.externalId,
        field: odds.providerMarketId ?? odds.market,
      });
      continue;
    }
    if (!(odds.decimalOdds > 1) || !Number.isFinite(odds.decimalOdds)) {
      issues.push({
        code: "invalid_odds",
        message: "Decimal odds must be greater than 1",
        externalId: match.externalId,
        field: odds.providerMarketId ?? odds.selection,
      });
      continue;
    }
    if (!odds.timingKnown) {
      const existing = await tx.oddsSnapshot.findFirst({
        where: {
          matchId,
          dataSourceId,
          bookmaker: odds.bookmaker,
          market: odds.market,
          period: odds.period,
          line: odds.line,
          selection: odds.selection,
          timingKnown: false,
          decimalOdds: odds.decimalOdds,
        },
      });
      if (existing) {
        continue;
      }
    }
    const capturedAt = odds.timingKnown && odds.capturedAt ? new Date(odds.capturedAt) : observedAt;
    try {
      await tx.oddsSnapshot.create({
        data: {
          matchId,
          dataSourceId,
          bookmaker: odds.bookmaker,
          market: odds.market,
          period: odds.period,
          line: odds.line,
          providerMarketId: odds.providerMarketId,
          selection: odds.selection,
          decimalOdds: odds.decimalOdds,
          capturedAt,
          timingKnown: odds.timingKnown,
        },
      });
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
    }
  }
}

async function insertSnapshots(
  tx: Tx,
  dataSourceId: string,
  seasonId: string,
  teamIds: Map<string, string>,
  match: NormalizedMatch,
  issues: ValidationIssue[],
): Promise<void> {
  for (const snapshot of match.snapshots) {
    const teamId = teamIds.get(snapshot.teamExternalId);
    if (!teamId) {
      continue;
    }
    const asOf = new Date(snapshot.asOf);
    const existing = await tx.teamStatisticsSnapshot.findUnique({
      where: {
        teamId_seasonId_dataSourceId_asOf: { teamId, seasonId, dataSourceId, asOf },
      },
    });
    const publishedAt = snapshot.publishedAt ? new Date(snapshot.publishedAt) : null;
    const periodStart = snapshot.periodStart ? new Date(snapshot.periodStart) : null;
    const periodEnd = snapshot.periodEnd ? new Date(snapshot.periodEnd) : null;
    const fetchedAt = new Date(snapshot.fetchedAt ?? match.raw.fetchedAt);
    if (existing) {
      if (stableJson(existing.statistics) !== stableJson(snapshot.statistics)) {
        issues.push({
          code: "snapshot_conflict",
          message: "An existing team snapshot was kept. Historical snapshots are not overwritten.",
          externalId: match.externalId,
        });
        continue;
      }
      const provenance: Prisma.TeamStatisticsSnapshotUpdateInput = {};
      if (!existing.publishedAt && publishedAt) {
        provenance.publishedAt = publishedAt;
      }
      if (!existing.periodStart && periodStart) {
        provenance.periodStart = periodStart;
      }
      if (!existing.periodEnd && periodEnd) {
        provenance.periodEnd = periodEnd;
      }
      if (existing.availability === "UNKNOWN" && snapshot.availability === "RECONSTRUCTED") {
        provenance.availability = "RECONSTRUCTED";
      }
      if (existing.availability === "UNKNOWN" && snapshot.availability === "PUBLISHED" && publishedAt) {
        provenance.availability = "PUBLISHED";
      }
      if (Object.keys(provenance).length > 0) {
        await tx.teamStatisticsSnapshot.update({ where: { id: existing.id }, data: provenance });
      }
      continue;
    }
    await tx.teamStatisticsSnapshot.create({
      data: {
        teamId,
        seasonId,
        dataSourceId,
        asOf,
        periodStart,
        periodEnd,
        publishedAt,
        fetchedAt,
        availability: snapshot.availability === "PUBLISHED" && !publishedAt ? "UNKNOWN" : snapshot.availability,
        statistics: snapshot.statistics as Prisma.InputJsonValue,
      },
    });
  }
}

async function insertRaw(tx: Tx, dataSourceId: string, match: NormalizedMatch): Promise<void> {
  const existing = await tx.rawProviderRecord.findUnique({
    where: {
      dataSourceId_category_externalId_checksum: {
        dataSourceId,
        category: match.raw.category,
        externalId: match.raw.externalId,
        checksum: match.raw.checksum,
      },
    },
  });
  if (existing) {
    return;
  }
  await tx.rawProviderRecord.create({
    data: {
      dataSourceId,
      category: match.raw.category,
      externalId: match.raw.externalId,
      payload: match.raw.payload as Prisma.InputJsonValue,
      fetchedAt: new Date(match.raw.fetchedAt),
      sourceUpdatedAt: match.raw.sourceUpdatedAt ? new Date(match.raw.sourceUpdatedAt) : null,
      checksum: match.raw.checksum,
    },
  });
}

function matchScoreFields(match: NormalizedMatch) {
  return {
    scoreSemantics: match.scoreSemantics ?? null,
    reportedHomeGoals: match.reportedHomeGoals ?? null,
    reportedAwayGoals: match.reportedAwayGoals ?? null,
    extraTimeMinutes: match.extraTimeMinutes ?? null,
    homeGoalsAfterExtraTime: match.homeGoalsAfterExtraTime ?? null,
    awayGoalsAfterExtraTime: match.awayGoalsAfterExtraTime ?? null,
    penaltyHomeGoals: match.penaltyHomeGoals ?? null,
    penaltyAwayGoals: match.penaltyAwayGoals ?? null,
    neutralVenue: match.neutralVenue ?? null,
    noHomeAway: match.noHomeAway ?? null,
    stage: match.stage ?? null,
    leg: match.leg ?? null,
  };
}

async function recordTeamMappingReview(
  prisma: PrismaClient,
  input: {
    dataSourceId: string;
    externalId: string;
    observedName: string;
    candidateTeamId: string | null;
    status: "PENDING" | "CONFLICT";
    reason: string;
  },
): Promise<void> {
  const existing = await prisma.teamMappingReview.findUnique({
    where: {
      dataSourceId_externalId_observedName: {
        dataSourceId: input.dataSourceId,
        externalId: input.externalId,
        observedName: input.observedName,
      },
    },
  });
  if (existing && (existing.status === "RESOLVED" || existing.status === "IGNORED")) {
    return;
  }
  await prisma.teamMappingReview.upsert({
    where: {
      dataSourceId_externalId_observedName: {
        dataSourceId: input.dataSourceId,
        externalId: input.externalId,
        observedName: input.observedName,
      },
    },
    create: input,
    update: {
      candidateTeamId: input.candidateTeamId,
      status: input.status,
      reason: input.reason,
    },
  });
}

async function findMappedId(
  db: PrismaClient | Tx,
  dataSourceId: string,
  entityType: "COMPETITION" | "SEASON" | "TEAM" | "PLAYER" | "MATCH",
  externalId: string,
  field: "competitionId" | "seasonId" | "teamId" | "playerId" | "matchId",
): Promise<string | null> {
  const mapping = await db.providerEntityMapping.findUnique({
    where: {
      dataSourceId_entityType_externalId: { dataSourceId, entityType, externalId },
    },
  });
  const value = mapping?.[field];
  return typeof value === "string" ? value : null;
}

function parseOptionalDate(value: string | null | undefined): Date | null {
  if (!value) {
    return null;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function sameDecimal(left: { toNumber(): number } | null, right: number | null): boolean {
  if (left === null || right === null) {
    return left === null && right === null;
  }
  return left.toNumber() === right;
}

function stableJson(value: unknown): string {
  return stableStringify(value ?? null);
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

async function insertMatchObservation(
  tx: Tx,
  input: {
    matchId: string;
    dataSourceId: string;
    eventTime: Date;
    publishedAt: Date | null;
    fetchedAt: Date;
    status: "SCHEDULED" | "LIVE" | "FINISHED" | "POSTPONED" | "CANCELLED" | "ABANDONED" | "UNKNOWN";
    homeGoals: number | null;
    awayGoals: number | null;
    scoreSemantics: "REGULATION" | "AFTER_EXTRA_TIME" | "SHOOTOUT" | "UNKNOWN" | null;
    kickoffPrecision: "INSTANT" | "DATE_ONLY" | "CLOCK_WITHOUT_ZONE";
    rawChecksum: string;
  },
): Promise<void> {
  const stateFingerprint = createHash("sha256")
    .update(
      stableStringify({
        awayGoals: input.awayGoals,
        eventTime: input.eventTime.toISOString(),
        homeGoals: input.homeGoals,
        kickoffPrecision: input.kickoffPrecision,
        scoreSemantics: input.scoreSemantics,
        status: input.status,
      }),
    )
    .digest("hex");
  const existing = await tx.matchObservation.findUnique({
    where: {
      matchId_dataSourceId_stateFingerprint: {
        matchId: input.matchId,
        dataSourceId: input.dataSourceId,
        stateFingerprint,
      },
    },
    select: { id: true },
  });
  if (existing) {
    return;
  }
  try {
    await tx.matchObservation.create({
      data: {
        matchId: input.matchId,
        dataSourceId: input.dataSourceId,
        eventTime: input.eventTime,
        publishedAt: input.publishedAt,
        fetchedAt: input.fetchedAt,
        firstObservedAt: new Date(),
        status: input.status,
        homeGoals: input.homeGoals,
        awayGoals: input.awayGoals,
        scoreSemantics: input.scoreSemantics,
        kickoffPrecision: input.kickoffPrecision,
        stateFingerprint,
        rawChecksum: input.rawChecksum,
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) {
      throw error;
    }
  }
}
