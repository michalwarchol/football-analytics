import { Prisma, type PrismaClient } from "@football-analytics/database";
import type { HistoricalDataCategory } from "./config.js";

export interface CheckpointKey {
  dataSourceId: string;
  competitionExternalId: string;
  competitionName: string;
  competitionCountry: string;
  seasonExternalId: string;
  seasonName: string;
  category: HistoricalDataCategory;
  configFingerprint: string;
}

export interface CheckpointState {
  id: string;
  status: "PENDING" | "RUNNING" | "PARTIAL" | "COMPLETED" | "FAILED";
  pagesExpected: number | null;
  pagesCompleted: number;
  recordsPersisted: number;
  providerTotalResults: number | null;
  attemptCount: number;
  lastError: string | null;
}

type CheckpointDelegate = PrismaClient["historicalImportCheckpoint"];

export async function readCheckpoint(prisma: PrismaClient, key: CheckpointKey): Promise<CheckpointState | null> {
  const row = await prisma.historicalImportCheckpoint.findFirst({
    where: {
      dataSourceId: key.dataSourceId,
      competitionExternalId: key.competitionExternalId,
      seasonExternalId: key.seasonExternalId,
      category: key.category,
      configFingerprint: key.configFingerprint,
    },
  });
  return row ? toState(row) : null;
}

export async function markCheckpointRunning(prisma: PrismaClient, key: CheckpointKey): Promise<CheckpointState> {
  const now = new Date();
  const existing = await readCheckpoint(prisma, key);
  if (!existing) {
    const created = await prisma.historicalImportCheckpoint.create({
      data: {
        ...key,
        status: "RUNNING",
        attemptCount: 1,
        startedAt: now,
        pagesCompleted: 0,
        recordsPersisted: 0,
      },
    });
    await prisma.historicalImportAttempt.create({
      data: { checkpointId: created.id, status: "RUNNING", startedAt: now },
    });
    return toState(created);
  }
  const updated = await prisma.historicalImportCheckpoint.update({
    where: { id: existing.id },
    data: {
      status: "RUNNING",
      attemptCount: { increment: 1 },
      startedAt: now,
      completedAt: null,
      lastError: null,
      competitionName: key.competitionName,
      competitionCountry: key.competitionCountry,
    },
  });
  await prisma.historicalImportAttempt.create({
    data: { checkpointId: updated.id, status: "RUNNING", startedAt: now },
  });
  return toState(updated);
}

const PRESERVED_SYNC_KEYS = [
  "lastSuccessfulValidatedFetchAt",
  "lastSuccessfulCompleteSyncAt",
  "lastChangedDataAt",
] as const;

export async function finishCheckpoint(
  prisma: PrismaClient,
  checkpointId: string,
  input: {
    status: "PARTIAL" | "COMPLETED" | "FAILED";
    pagesExpected: number | null;
    pagesCompleted: number;
    recordsPersisted: number;
    providerTotalResults: number | null;
    lastError: string | null;
    summary: Record<string, unknown>;
  },
): Promise<void> {
  const existing = await prisma.historicalImportCheckpoint.findUniqueOrThrow({
    where: { id: checkpointId },
    select: { summary: true },
  });
  const completedAt = new Date();
  const summary = mergeSyncSummary(asRecord(existing.summary), input.summary, input.status, completedAt, input.pagesCompleted);
  await prisma.historicalImportCheckpoint.update({
    where: { id: checkpointId },
    data: {
      status: input.status,
      pagesExpected: input.pagesExpected,
      pagesCompleted: input.pagesCompleted,
      recordsPersisted: input.recordsPersisted,
      providerTotalResults: input.providerTotalResults,
      lastError: input.lastError,
      completedAt,
      summary: summary as Prisma.InputJsonValue,
    },
  });
  const attempt = await prisma.historicalImportAttempt.findFirst({
    where: { checkpointId, status: "RUNNING" },
    orderBy: { startedAt: "desc" },
  });
  if (attempt) {
    await prisma.historicalImportAttempt.update({
      where: { id: attempt.id },
      data: {
        status: input.status,
        completedAt,
        pagesFetched: input.pagesCompleted,
        recordsPersisted: input.recordsPersisted,
        errorMessage: input.lastError,
        summary: summary as Prisma.InputJsonValue,
      },
    });
  }
}

function mergeSyncSummary(
  previous: Record<string, unknown>,
  incoming: Record<string, unknown>,
  status: "PARTIAL" | "COMPLETED" | "FAILED",
  completedAt: Date,
  pagesCompleted: number,
): Record<string, unknown> {
  const summary: Record<string, unknown> = { ...previous, ...incoming, completionState: status };
  if (status !== "COMPLETED") {
    for (const key of PRESERVED_SYNC_KEYS) {
      if (key in previous) {
        summary[key] = previous[key];
      } else {
        delete summary[key];
      }
    }
    return summary;
  }
  summary.lastSuccessfulCompleteSyncAt = completedAt.toISOString();
  summary.requestCount = pagesCompleted;
  if (typeof incoming.validatedFetchAt === "string") {
    summary.lastSuccessfulValidatedFetchAt = incoming.validatedFetchAt;
  }
  const inserted = countOrZero(incoming.fixturesInserted);
  const updated = countOrZero(incoming.fixturesUpdated);
  const changed = incoming.dataChanged === true || inserted + updated > 0;
  if (changed) {
    summary.lastChangedDataAt =
      typeof incoming.validatedFetchAt === "string" ? incoming.validatedFetchAt : completedAt.toISOString();
  } else if ("lastChangedDataAt" in previous) {
    summary.lastChangedDataAt = previous.lastChangedDataAt;
  } else {
    delete summary.lastChangedDataAt;
  }
  return summary;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function countOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function toState(row: Awaited<ReturnType<CheckpointDelegate["findFirstOrThrow"]>>): CheckpointState {
  return {
    id: row.id,
    status: row.status,
    pagesExpected: row.pagesExpected,
    pagesCompleted: row.pagesCompleted,
    recordsPersisted: row.recordsPersisted,
    providerTotalResults: row.providerTotalResults,
    attemptCount: row.attemptCount,
    lastError: row.lastError,
  };
}
