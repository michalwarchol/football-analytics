import { Prisma, type PrismaClient } from "@football-analytics/database";
import type { ProspectiveLedgerSummary } from "@football-analytics/shared";

export const FIXTURE_PAGE_SIZES = [10, 20, 50] as const;
export const OPERATIONAL_POLICY = "manual-daily-v1";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export interface FixtureGroupQuery {
  page: number;
  pageSize: number;
  competitionId?: string;
  from?: string;
  to?: string;
  model?: string;
  modelVersion?: string;
  role?: "PRIMARY" | "SHADOW";
  status?: "ACTIVE" | "SUPERSEDED" | "INVALIDATED";
  timing?: "ON_TIME" | "LATE";
  policy?: string;
  matchStatus?: string;
  view?: "upcoming" | "results" | "all";
  sort?: "kickoff_asc" | "kickoff_desc" | "created_desc" | "competition";
}

export interface FixtureGroupKey {
  matchId: string;
  policyName: string;
  scheduledKickoff: Date;
}

export interface FixtureGroupSelection {
  keys: FixtureGroupKey[];
  total: number;
  totalPredictionRows: number;
  totalPages: number;
  hasNext: boolean;
  hasPrevious: boolean;
}

interface CountRow {
  total: number | bigint;
  prediction_rows: number | bigint;
}

interface KeyRow {
  match_id: string;
  policy_name: string;
  scheduled_kickoff: Date;
}

interface CoverageRow {
  fixture_groups: number | bigint;
  unique_matches: number | bigint;
  prediction_rows: number | bigint;
  completed_fixtures: number | bigint;
  pending_fixtures: number | bigint;
  unresolved_fixtures: number | bigint;
  full_coverage: number | bigint;
  incomplete_coverage: number | bigint;
}

interface VersionRow {
  model_name: string;
  model_version: string;
  policy_name: string;
  prediction_role: string;
}

interface PerformanceRow extends VersionRow {
  prediction_rows: number | bigint;
  evaluated_fixtures: number | bigint;
  match_ids: string[];
  log_loss: unknown;
  brier_score: unknown;
  accuracy: unknown;
}

export function warsawDayStart(isoDate: string): Date {
  return zonedDateTime(isoDate, "00:00:00");
}

export function warsawDayEndExclusive(isoDate: string): Date {
  const [year, month, day] = isoDate.split("-").map(Number);
  const next = new Date(Date.UTC(year!, (month ?? 1) - 1, (day ?? 1) + 1));
  return zonedDateTime(next.toISOString().slice(0, 10), "00:00:00");
}

export function resolveSort(query: FixtureGroupQuery): NonNullable<FixtureGroupQuery["sort"]> {
  if (query.sort) return query.sort;
  if (query.view === "upcoming") return "kickoff_asc";
  return "kickoff_desc";
}

export async function selectFixtureGroups(db: PrismaClient, query: FixtureGroupQuery): Promise<FixtureGroupSelection> {
  const where = whereSql(query);
  const orderBy = orderSql(resolveSort(query));
  const offset = (query.page - 1) * query.pageSize;
  const [countRows, keyRows] = await Promise.all([
    db.$queryRaw<CountRow[]>(Prisma.sql`
      WITH ${groupedCte(where)}
      SELECT
        COUNT(*)::int AS total,
        COALESCE((
          SELECT COUNT(*)::int
          FROM "ProspectivePrediction" prediction
          JOIN grouped ON grouped.match_id = prediction."matchId"
            AND grouped.policy_name = prediction."policyName"
            AND grouped.scheduled_kickoff = prediction."scheduledKickoffTime"
        ), 0)::int AS prediction_rows
      FROM grouped
    `),
    db.$queryRaw<KeyRow[]>(Prisma.sql`
      WITH ${groupedCte(where)}
      SELECT match_id::text AS match_id, policy_name, scheduled_kickoff
      FROM grouped
      ORDER BY ${orderBy}
      LIMIT ${query.pageSize} OFFSET ${offset}
    `),
  ]);
  const total = asNumber(countRows[0]?.total);
  const totalPages = total === 0 ? 0 : Math.ceil(total / query.pageSize);
  return {
    keys: keyRows.map((row) => ({
      matchId: row.match_id,
      policyName: row.policy_name,
      scheduledKickoff: new Date(row.scheduled_kickoff),
    })),
    total,
    totalPredictionRows: asNumber(countRows[0]?.prediction_rows),
    totalPages,
    hasNext: query.page < totalPages,
    hasPrevious: query.page > 1 && total > 0,
  };
}

export async function selectLedgerSummary(db: PrismaClient, query: FixtureGroupQuery): Promise<ProspectiveLedgerSummary> {
  const where = whereSql(query);
  const [coverageRows, versionRows, performanceRows, policyRows] = await Promise.all([
    db.$queryRaw<CoverageRow[]>(Prisma.sql`
      WITH ${groupedCte(where)},
      group_rows AS (
        SELECT
          grouped.match_id,
          grouped.policy_name,
          grouped.scheduled_kickoff,
          match.status::text AS match_status,
          outcome.eligible AS eligible,
          outcome."exclusionReason" AS exclusion_reason,
          COUNT(prediction.id)::int AS prediction_rows,
          BOOL_OR(model.name = 'xgboost_c' AND model.version = '1.0.0' AND prediction."recordStatus"::text = 'ACTIVE') AS xgb_100,
          BOOL_OR(model.name = 'xgboost_c' AND model.version = '1.1.0' AND prediction."recordStatus"::text = 'ACTIVE') AS xgb_110,
          BOOL_OR(model.name = 'elo' AND model.version = '1.0.0' AND prediction."recordStatus"::text = 'ACTIVE') AS elo_100,
          BOOL_OR(model.name = 'elo' AND model.version = '1.1.0' AND prediction."recordStatus"::text = 'ACTIVE') AS elo_110
        FROM grouped
        JOIN "Match" match ON match.id = grouped.match_id
        LEFT JOIN "ProspectiveOutcome" outcome ON outcome."matchId" = match.id
        JOIN "ProspectivePrediction" prediction
          ON prediction."matchId" = grouped.match_id
         AND prediction."policyName" = grouped.policy_name
         AND prediction."scheduledKickoffTime" = grouped.scheduled_kickoff
        JOIN "DeployedModel" model ON model.id = prediction."deployedModelId"
        GROUP BY grouped.match_id, grouped.policy_name, grouped.scheduled_kickoff, match.status, outcome.eligible, outcome."exclusionReason"
      )
      SELECT
        COUNT(*)::int AS fixture_groups,
        COUNT(DISTINCT match_id)::int AS unique_matches,
        COALESCE(SUM(prediction_rows), 0)::int AS prediction_rows,
        COUNT(*) FILTER (WHERE eligible IS TRUE)::int AS completed_fixtures,
        COUNT(*) FILTER (WHERE eligible IS NOT TRUE AND match_status IN ('SCHEDULED', 'LIVE', 'POSTPONED'))::int AS pending_fixtures,
        COUNT(*) FILTER (
          WHERE match_status IN ('CANCELLED', 'ABANDONED')
            OR (eligible IS FALSE AND exclusion_reason IS NOT NULL AND exclusion_reason <> 'not_finished')
        )::int AS unresolved_fixtures,
        COUNT(*) FILTER (WHERE xgb_100 AND xgb_110 AND elo_100 AND elo_110)::int AS full_coverage,
        COUNT(*) FILTER (WHERE NOT (xgb_100 AND xgb_110 AND elo_100 AND elo_110))::int AS incomplete_coverage
      FROM group_rows
    `),
    db.$queryRaw<VersionRow[]>(Prisma.sql`
      WITH ${groupedCte(where)}
      SELECT DISTINCT
        model.name AS model_name,
        model.version AS model_version,
        prediction."policyName" AS policy_name,
        COALESCE(NULLIF(prediction.provenance->>'prediction_role', ''), NULLIF(prediction."freshnessDetail"->>'prediction_role', ''), 'PRIMARY') AS prediction_role
      FROM grouped
      JOIN "ProspectivePrediction" prediction
        ON prediction."matchId" = grouped.match_id
       AND prediction."policyName" = grouped.policy_name
       AND prediction."scheduledKickoffTime" = grouped.scheduled_kickoff
      JOIN "DeployedModel" model ON model.id = prediction."deployedModelId"
      ORDER BY model_name, model_version, policy_name, prediction_role
    `),
    db.$queryRaw<PerformanceRow[]>(Prisma.sql`
      WITH ${groupedCte(where)},
      scored AS (
        SELECT
          model.name AS model_name,
          model.version AS model_version,
          prediction."policyName" AS policy_name,
          COALESCE(NULLIF(prediction.provenance->>'prediction_role', ''), NULLIF(prediction."freshnessDetail"->>'prediction_role', ''), 'PRIMARY') AS prediction_role,
          prediction."matchId"::text AS match_id,
          CASE
            WHEN outcome."homeGoals" > outcome."awayGoals" THEN prediction."homeWinProbability"
            WHEN outcome."homeGoals" < outcome."awayGoals" THEN prediction."awayWinProbability"
            ELSE prediction."drawProbability"
          END AS observed_probability,
          CASE
            WHEN prediction."homeWinProbability" >= prediction."drawProbability"
             AND prediction."homeWinProbability" >= prediction."awayWinProbability" THEN 'H'
            WHEN prediction."drawProbability" >= prediction."awayWinProbability" THEN 'D'
            ELSE 'A'
          END AS predicted,
          CASE
            WHEN outcome."homeGoals" > outcome."awayGoals" THEN 'H'
            WHEN outcome."homeGoals" < outcome."awayGoals" THEN 'A'
            ELSE 'D'
          END AS actual,
          (
            POWER(prediction."homeWinProbability" - CASE WHEN outcome."homeGoals" > outcome."awayGoals" THEN 1 ELSE 0 END, 2)
            + POWER(prediction."drawProbability" - CASE WHEN outcome."homeGoals" = outcome."awayGoals" THEN 1 ELSE 0 END, 2)
            + POWER(prediction."awayWinProbability" - CASE WHEN outcome."homeGoals" < outcome."awayGoals" THEN 1 ELSE 0 END, 2)
          ) AS brier
        FROM grouped
        JOIN "ProspectivePrediction" prediction
          ON prediction."matchId" = grouped.match_id
         AND prediction."policyName" = grouped.policy_name
         AND prediction."scheduledKickoffTime" = grouped.scheduled_kickoff
        JOIN "DeployedModel" model ON model.id = prediction."deployedModelId"
        JOIN "ProspectiveOutcome" outcome ON outcome."matchId" = prediction."matchId"
        WHERE prediction."recordStatus"::text = 'ACTIVE'
          AND prediction.timing::text = 'ON_TIME'
          AND outcome.eligible = true
          AND outcome."homeGoals" IS NOT NULL
          AND outcome."awayGoals" IS NOT NULL
      )
      SELECT
        model_name,
        model_version,
        policy_name,
        prediction_role,
        COUNT(*)::int AS prediction_rows,
        COUNT(DISTINCT match_id)::int AS evaluated_fixtures,
        array_agg(DISTINCT match_id) AS match_ids,
        AVG(-LN(GREATEST(observed_probability::double precision, 0.000000000000001))) AS log_loss,
        AVG(brier::double precision) AS brier_score,
        AVG(CASE WHEN predicted = actual THEN 1.0 ELSE 0.0 END) AS accuracy
      FROM scored
      GROUP BY model_name, model_version, policy_name, prediction_role
      ORDER BY model_name, model_version, policy_name, prediction_role
    `),
    db.$queryRaw<Array<{ policy_name: string }>>(Prisma.sql`
      WITH ${groupedCte(where)}
      SELECT DISTINCT policy_name FROM grouped ORDER BY policy_name
    `),
  ]);
  const coverage = coverageRows[0];
  const populations = performanceRows.map((row) => new Set(row.match_ids ?? []));
  const populationsDiffer = populations.some((ids, index) =>
    populations.some((other, otherIndex) => otherIndex !== index && !sameSet(ids, other)),
  );
  const modelPerformance = performanceRows.map((row) => {
    const evaluatedFixtures = asNumber(row.evaluated_fixtures);
    const role = row.prediction_role === "SHADOW" ? "SHADOW" : "PRIMARY";
    return {
      modelName: row.model_name,
      modelVersion: row.model_version,
      predictionRole: role as "PRIMARY" | "SHADOW",
      policyName: row.policy_name,
      evaluatedFixtures,
      predictionRows: asNumber(row.prediction_rows),
      logLoss: asNullableNumber(row.log_loss),
      brierScore: asNullableNumber(row.brier_score),
      accuracy: asNullableNumber(row.accuracy),
      sampleLimitation:
        evaluatedFixtures < 30
          ? "Fewer than 30 evaluated fixtures. This does not show that one model is better."
          : "The sample identifies this model version and policy only.",
    };
  });
  return {
    policyName: query.policy ?? null,
    operationalPolicy: OPERATIONAL_POLICY,
    policiesInResult: policyRows.map((row) => row.policy_name),
    filtersIndependentOfPage: true,
    fixtureGroups: asNumber(coverage?.fixture_groups),
    uniqueMatches: asNumber(coverage?.unique_matches),
    predictionRows: asNumber(coverage?.prediction_rows),
    completedFixtures: asNumber(coverage?.completed_fixtures),
    pendingFixtures: asNumber(coverage?.pending_fixtures),
    unresolvedFixtures: asNumber(coverage?.unresolved_fixtures),
    fullModelCoverageFixtures: asNumber(coverage?.full_coverage),
    incompleteModelCoverageFixtures: asNumber(coverage?.incomplete_coverage),
    availableModelVersions: versionRows.map((row) => ({
      modelName: row.model_name,
      modelVersion: row.model_version,
      predictionRole: row.prediction_role === "SHADOW" ? "SHADOW" : "PRIMARY",
      policyName: row.policy_name,
    })),
    modelPerformance,
    populationsDiffer,
    countUnits: {
      fixtureGroups: "match_policy_and_scheduled_kickoff",
      uniqueMatches: "match_id",
      predictionRows: "prediction_rows",
      completedFixtures: "fixture_groups_with_an_eligible_outcome",
      pendingFixtures: "fixture_groups_still_scheduled_live_or_postponed",
      fullModelCoverageFixtures: "fixture_groups_with_four_active_model_versions",
    },
    statement: populationsDiffer
      ? "Stored probabilities are not guaranteed outcomes. Log loss and Brier score name the model version, policy, and evaluated fixture count. These versions were not all scored on the same fixtures, so the numbers are not a ranking."
      : "Stored probabilities are not guaranteed outcomes. Log loss and Brier score name the model version, policy, and evaluated fixture count. A small sample does not establish that one model is better.",
  };
}

function groupedCte(where: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    qualified AS (
      SELECT
        p."matchId" AS match_id,
        p."policyName" AS policy_name,
        p."scheduledKickoffTime" AS scheduled_kickoff,
        p."createdAt" AS created_at,
        c.name AS competition_name
      FROM "ProspectivePrediction" p
      JOIN "Match" match_row ON match_row.id = p."matchId"
      JOIN "Season" s ON s.id = match_row."seasonId"
      JOIN "Competition" c ON c.id = s."competitionId"
      JOIN "DeployedModel" model ON model.id = p."deployedModelId"
      WHERE ${where}
    ),
    grouped AS (
      SELECT
        match_id,
        policy_name,
        scheduled_kickoff,
        MAX(created_at) AS latest_created_at,
        MIN(competition_name) AS competition_name
      FROM qualified
      GROUP BY match_id, policy_name, scheduled_kickoff
    )
  `;
}

function whereSql(query: FixtureGroupQuery): Prisma.Sql {
  const filters: Prisma.Sql[] = [Prisma.sql`p.origin = 'PROSPECTIVE'`];
  if (query.competitionId) filters.push(Prisma.sql`s."competitionId" = ${query.competitionId}::uuid`);
  if (query.policy) filters.push(Prisma.sql`p."policyName" = ${query.policy}`);
  if (query.model) filters.push(Prisma.sql`model.name = ${query.model}`);
  if (query.modelVersion) filters.push(Prisma.sql`model.version = ${query.modelVersion}`);
  if (query.role) {
    filters.push(
      Prisma.sql`COALESCE(NULLIF(p.provenance->>'prediction_role', ''), NULLIF(p."freshnessDetail"->>'prediction_role', ''), 'PRIMARY') = ${query.role}`,
    );
  }
  if (query.status) filters.push(Prisma.sql`p."recordStatus"::text = ${query.status}`);
  if (query.timing) filters.push(Prisma.sql`p.timing::text = ${query.timing}`);
  if (query.matchStatus) filters.push(Prisma.sql`match_row.status::text = ${query.matchStatus}`);
  if ((query.view ?? "all") === "upcoming") {
    filters.push(
      Prisma.sql`(match_row.status::text = 'POSTPONED' OR (match_row.status::text IN ('SCHEDULED', 'LIVE') AND match_row."kickoffTime" >= NOW()))`,
    );
  }
  if (query.view === "results") filters.push(Prisma.sql`match_row.status::text = 'FINISHED'`);
  if (query.from) filters.push(Prisma.sql`p."scheduledKickoffTime" >= ${lowerBound(query.from)}`);
  if (query.to) {
    const upper = upperBound(query.to);
    filters.push(
      upper.exclusive
        ? Prisma.sql`p."scheduledKickoffTime" < ${upper.date}`
        : Prisma.sql`p."scheduledKickoffTime" <= ${upper.date}`,
    );
  }
  return filters.slice(1).reduce((querySql, filter) => Prisma.sql`${querySql} AND ${filter}`, filters[0]!);
}

function orderSql(sort: NonNullable<FixtureGroupQuery["sort"]>): Prisma.Sql {
  if (sort === "kickoff_asc") return Prisma.sql`scheduled_kickoff ASC, match_id ASC, policy_name ASC`;
  if (sort === "created_desc") return Prisma.sql`latest_created_at DESC, match_id ASC, policy_name ASC, scheduled_kickoff ASC`;
  if (sort === "competition") return Prisma.sql`competition_name ASC, scheduled_kickoff ASC, match_id ASC, policy_name ASC`;
  return Prisma.sql`scheduled_kickoff DESC, match_id ASC, policy_name ASC`;
}

function lowerBound(value: string): Date {
  return DATE_ONLY.test(value) ? warsawDayStart(value) : new Date(value);
}

function upperBound(value: string): { date: Date; exclusive: boolean } {
  if (DATE_ONLY.test(value)) return { date: warsawDayEndExclusive(value), exclusive: true };
  return { date: new Date(value), exclusive: false };
}

function zonedDateTime(date: string, time: string): Date {
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute, second] = time.split(":").map(Number);
  const utcGuess = new Date(Date.UTC(year!, (month ?? 1) - 1, day!, hour ?? 0, minute ?? 0, second ?? 0));
  return new Date(utcGuess.getTime() - timeZoneOffsetMinutes(utcGuess, "Europe/Warsaw") * 60_000);
}

function timeZoneOffsetMinutes(instant: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = formatter.formatToParts(instant);
  const pick = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value);
  let hour = pick("hour");
  let day = pick("day");
  if (hour === 24) {
    hour = 0;
    day += 1;
  }
  const zoned = Date.UTC(pick("year"), pick("month") - 1, day, hour, pick("minute"), pick("second"));
  return Math.round((zoned - instant.getTime()) / 60_000);
}

function asNumber(value: number | bigint | undefined): number {
  if (typeof value === "bigint") return Number(value);
  return value ?? 0;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "object" && "toNumber" in value && typeof value.toNumber === "function") {
    const numeric = value.toNumber();
    return typeof numeric === "number" && Number.isFinite(numeric) ? numeric : null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sameSet(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}
