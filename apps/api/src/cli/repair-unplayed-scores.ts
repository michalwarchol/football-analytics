import { config } from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Prisma, createPrismaClient } from "@football-analytics/database";
import { isProviderPlaceholderScore } from "../ingestion/footystats/unplayed-score.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
config({ path: path.join(repoRoot, ".env") });

interface CandidateRow {
  match_id: string;
  competition_name: string;
  season_name: string;
  status: string;
  home_goals: number | null;
  away_goals: number | null;
  provider_status: string | null;
  home_goal_count: unknown;
  away_goal_count: unknown;
  home_goal_minutes: unknown;
  away_goal_minutes: unknown;
  home_shots: unknown;
  away_shots: unknown;
  home_ft: unknown;
  away_ft: unknown;
}

const prisma = createPrismaClient();
const apply = process.argv.includes("--apply");

try {
  const rows = await prisma.$queryRaw<CandidateRow[]>`
    SELECT
      m.id::text AS match_id,
      c.name AS competition_name,
      s.name AS season_name,
      m.status::text AS status,
      m."homeGoals" AS home_goals,
      m."awayGoals" AS away_goals,
      r.payload->>'status' AS provider_status,
      r.payload->'homeGoalCount' AS home_goal_count,
      r.payload->'awayGoalCount' AS away_goal_count,
      r.payload->'homeGoals' AS home_goal_minutes,
      r.payload->'awayGoals' AS away_goal_minutes,
      r.payload->'team_a_shots' AS home_shots,
      r.payload->'team_b_shots' AS away_shots,
      r.payload->'homeGoalCountFT' AS home_ft,
      r.payload->'awayGoalCountFT' AS away_ft
    FROM "Match" m
    JOIN "Season" s ON s.id = m."seasonId"
    JOIN "Competition" c ON c.id = s."competitionId"
    JOIN "ProviderEntityMapping" pem ON pem."matchId" = m.id AND pem."entityType" = 'MATCH'
    JOIN LATERAL (
      SELECT payload
      FROM "RawProviderRecord"
      WHERE category = 'MATCH' AND "externalId" = pem."externalId"
      ORDER BY "fetchedAt" DESC
      LIMIT 1
    ) r ON TRUE
    WHERE m.status::text IN ('CANCELLED', 'POSTPONED', 'ABANDONED', 'SCHEDULED', 'UNKNOWN')
      AND m."homeGoals" IS NOT NULL
      AND m."awayGoals" IS NOT NULL
  `;
  const accepted = rows.filter((row) =>
    isProviderPlaceholderScore({
      status: row.status,
      homeGoals: asInt(row.home_goals),
      awayGoals: asInt(row.away_goals),
      providerStatus: row.provider_status,
      homeGoalCount: unwrapJson(row.home_goal_count),
      awayGoalCount: unwrapJson(row.away_goal_count),
      homeGoalMinutes: unwrapJson(row.home_goal_minutes),
      awayGoalMinutes: unwrapJson(row.away_goal_minutes),
      homeShots: unwrapJson(row.home_shots),
      awayShots: unwrapJson(row.away_shots),
      explicitHomeFt: unwrapJson(row.home_ft),
      explicitAwayFt: unwrapJson(row.away_ft),
    }),
  );
  const byCompetition: Record<string, number> = {};
  for (const row of accepted) {
    const key = `${row.competition_name} ${row.season_name} ${row.status}`;
    byCompetition[key] = (byCompetition[key] ?? 0) + 1;
  }
  const summary = {
    apply,
    candidates: rows.length,
    accepted: accepted.length,
    rejected: rows.length - accepted.length,
    by_competition: byCompetition,
  };
  if (!apply) {
    console.log(JSON.stringify({ ...summary, note: "Dry run. Pass --apply to null placeholder scores." }, null, 2));
  } else if (accepted.length === 0) {
    console.log(JSON.stringify({ ...summary, updated_matches: 0, updated_statistics: 0 }, null, 2));
  } else {
    const ids = accepted.map((row) => row.match_id);
    const idList = Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`));
    const matches = await prisma.$executeRaw`
      UPDATE "Match"
      SET
        "homeGoals" = NULL,
        "awayGoals" = NULL,
        "scoreSemantics" = 'UNKNOWN',
        "reportedHomeGoals" = NULL,
        "reportedAwayGoals" = NULL,
        "extraTimeMinutes" = NULL,
        "homeGoalsAfterExtraTime" = NULL,
        "awayGoalsAfterExtraTime" = NULL,
        "penaltyHomeGoals" = NULL,
        "penaltyAwayGoals" = NULL,
        "updatedAt" = NOW()
      WHERE id IN (${idList})
        AND status::text IN ('CANCELLED', 'POSTPONED', 'ABANDONED', 'SCHEDULED', 'UNKNOWN')
        AND "homeGoals" = 0
        AND "awayGoals" = 0
    `;
    const statistics = await prisma.$executeRaw`
      UPDATE "MatchStatistics"
      SET "xG" = NULL, "xGA" = NULL, "updatedAt" = NOW()
      WHERE "matchId" IN (${idList})
        AND shots IS NULL
        AND "shotsOnTarget" IS NULL
        AND "xG" = 0
        AND "xGA" = 0
    `;
    const updated = { matches, statistics };
    console.log(JSON.stringify({ ...summary, updated_matches: updated.matches, updated_statistics: updated.statistics }, null, 2));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Unplayed score repair failed");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}

function asInt(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "bigint" || typeof value === "number") {
    return Number(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function unwrapJson(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "null" || trimmed === "") {
      return null;
    }
    if (trimmed === "-1" || trimmed === "0") {
      return Number(trimmed);
    }
    if (trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as unknown;
      } catch {
        return value;
      }
    }
  }
  return value;
}
