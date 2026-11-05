/**
 * Per-competition synchronization state derived from import checkpoints.
 *
 * A complete validated refresh is fresh even when no fixture changed.
 * A failed or partial attempt does not replace the previous success time.
 * `completedAt` on a non-COMPLETED checkpoint is only the attempt finish time.
 */

export const CLOCK_ORDER_TOLERANCE_MS = 120_000;

export interface SyncAttemptView {
  status: string;
  startedAt: string;
  completedAt: string | null;
  pagesFetched: number;
  errorMessage: string | null;
}

export interface SyncCheckpointView {
  competitionExternalId: string;
  seasonExternalId: string;
  category: string;
  configFingerprint: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  pagesCompleted: number;
  lastError: string | null;
  summary: Record<string, unknown> | null;
  attempts: SyncAttemptView[];
}

export interface CompetitionSynchronization {
  competitionExternalId: string | null;
  providerSeasonId: string | null;
  attemptAt: string | null;
  lastSuccessfulValidatedFetchAt: string | null;
  lastSuccessfulCompleteSyncAt: string | null;
  requestCount: number | null;
  completionState: string;
  latestAttemptStatus: string | null;
  error: string | null;
}

const STATUS_RANK: Record<string, number> = {
  FAILED: 5,
  PARTIAL: 4,
  RUNNING: 3,
  PENDING: 2,
  COMPLETED: 1,
};

export function describeCompetitionSync(rows: SyncCheckpointView[]): CompetitionSynchronization {
  if (rows.length === 0) {
    return emptySync("MISSING");
  }
  const groups = new Map<string, SyncCheckpointView[]>();
  for (const row of rows) {
    const group = groups.get(row.configFingerprint) ?? [];
    group.push(row);
    groups.set(row.configFingerprint, group);
  }
  const grouped = [...groups.values()];
  const latestGroup = grouped.slice().sort((left, right) => groupActivity(right).localeCompare(groupActivity(left)))[0] ?? rows;
  const successful = grouped
    .map((group) => ({ group, at: groupSuccessTime(group) }))
    .filter((item): item is { group: SyncCheckpointView[]; at: string } => item.at !== null)
    .sort((left, right) => left.at.localeCompare(right.at));
  const best = successful.at(-1) ?? null;
  const worst = latestGroup.slice().sort((left, right) => (STATUS_RANK[right.status] ?? 0) - (STATUS_RANK[left.status] ?? 0))[0] ?? latestGroup[0]!;
  const identity = (best?.group ?? latestGroup).find((row) => row.category === "MATCHES") ?? (best?.group ?? latestGroup)[0]!;
  const matches = best?.group.find((row) => row.category === "MATCHES") ?? identity;
  return {
    competitionExternalId: identity.competitionExternalId,
    providerSeasonId: identity.seasonExternalId,
    attemptAt: groupActivity(latestGroup) || null,
    lastSuccessfulValidatedFetchAt: validatedFetch(matches),
    lastSuccessfulCompleteSyncAt: best?.at ?? null,
    requestCount: requestCount(matches),
    completionState: worst.status,
    latestAttemptStatus: worst.status,
    error: worst.status === "COMPLETED" ? null : worst.lastError ?? worst.attempts.find((attempt) => attempt.errorMessage)?.errorMessage ?? null,
  };
}

export function syncAgeHours(reference: Date, checkedAt: string): { ageHours: number; anomaly: "clock_skew" | "within_clock_order_tolerance" | null } {
  const observed = Date.parse(checkedAt);
  if (Number.isNaN(observed)) {
    return { ageHours: Number.POSITIVE_INFINITY, anomaly: "clock_skew" };
  }
  const delta = reference.getTime() - observed;
  if (delta >= 0) {
    return { ageHours: delta / 3_600_000, anomaly: null };
  }
  if (delta >= -CLOCK_ORDER_TOLERANCE_MS) {
    return { ageHours: 0, anomaly: "within_clock_order_tolerance" };
  }
  return { ageHours: delta / 3_600_000, anomaly: "clock_skew" };
}

function emptySync(completionState: string): CompetitionSynchronization {
  return {
    competitionExternalId: null,
    providerSeasonId: null,
    attemptAt: null,
    lastSuccessfulValidatedFetchAt: null,
    lastSuccessfulCompleteSyncAt: null,
    requestCount: null,
    completionState,
    latestAttemptStatus: null,
    error: null,
  };
}

function groupActivity(group: SyncCheckpointView[]): string {
  const times = group.flatMap((row) => [row.startedAt, ...row.attempts.map((attempt) => attempt.startedAt)]).filter((value): value is string => Boolean(value));
  return times.sort().at(-1) ?? "";
}

function groupSuccessTime(group: SyncCheckpointView[]): string | null {
  const times = group.map(successInstant);
  if (times.some((time) => time === null)) {
    return null;
  }
  return times.slice().sort()[0] ?? null;
}

function successInstant(row: SyncCheckpointView): string | null {
  const summary = row.summary ?? {};
  const recorded = typeof summary.lastSuccessfulCompleteSyncAt === "string" ? summary.lastSuccessfulCompleteSyncAt : null;
  if (recorded) {
    return recorded;
  }
  if (row.status === "COMPLETED" && row.completedAt) {
    return row.completedAt;
  }
  const attempt = row.attempts.find((item) => item.status === "COMPLETED" && item.completedAt);
  return attempt?.completedAt ?? null;
}

function validatedFetch(row: SyncCheckpointView): string | null {
  const summary = row.summary ?? {};
  return typeof summary.lastSuccessfulValidatedFetchAt === "string" ? summary.lastSuccessfulValidatedFetchAt : null;
}

function requestCount(row: SyncCheckpointView): number | null {
  const summary = row.summary ?? {};
  if (typeof summary.requestCount === "number" && Number.isFinite(summary.requestCount)) {
    return summary.requestCount;
  }
  const completed = row.attempts.find((attempt) => attempt.status === "COMPLETED");
  if (completed) {
    return completed.pagesFetched;
  }
  return row.status === "COMPLETED" ? row.pagesCompleted : null;
}
