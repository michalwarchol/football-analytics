import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@football-analytics/database";
import type {
  DeployedModelSummary,
  FixtureEvaluationStatus,
  FixtureGroupPage,
  FixtureModelComparison,
  FixtureSupersessionStatus,
  FreshnessStatus,
  Page,
  PredictionFixtureGroup,
  PredictionSummary,
  ProspectiveEvaluationSummary,
  ProspectiveLedgerSummary,
  UpcomingFixture,
  UpcomingPredictionReport,
} from "@football-analytics/shared";
import { toNumber } from "../common/map.js";
import { PrismaService } from "../database/prisma.service.js";
import {
  MANUAL_DAILY_POLICY,
  classifyManualDailyOpportunity,
  classifyOpportunity,
  buildUpcomingOpportunities,
  outcomeLabel,
  scorePrediction,
} from "./opportunities.js";
import { selectFixtureGroups, selectLedgerSummary } from "./fixture-groups.js";
import type { EvaluationQueryDto, FixtureGroupQueryDto, PredictionQueryDto, UpcomingQueryDto } from "./prediction-query.dto.js";

const TRACKED_MODELS = [
  ["xgboost_c", "1.0.0"],
  ["xgboost_c", "1.1.0"],
  ["elo", "1.0.0"],
  ["elo", "1.1.0"],
] as const;

const CURRENT_SEASON = "2026/2027";
const LEAGUES = ["Premier League", "La Liga", "Serie A", "Bundesliga", "Ligue 1"];

const predictionInclude = {
  model: true,
  match: {
    include: {
      homeTeam: { select: { id: true, name: true } },
      awayTeam: { select: { id: true, name: true } },
      season: { include: { competition: { select: { id: true, name: true, country: true } } } },
      prospectiveOutcome: true,
    },
  },
} satisfies Prisma.ProspectivePredictionInclude;

type PredictionRow = Prisma.ProspectivePredictionGetPayload<{ include: typeof predictionInclude }>;

@Injectable()
export class PredictionsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async upcoming(query: UpcomingQueryDto): Promise<Page<UpcomingFixture>> {
    const now = new Date();
    const where: Prisma.MatchWhereInput = {
      status: { in: ["SCHEDULED", "POSTPONED"] },
      kickoffTime: {
        gte: query.from ? new Date(query.from) : now,
        ...(query.to ? { lte: new Date(query.to) } : {}),
      },
      ...(query.competitionId ? { season: { competitionId: query.competitionId } } : {}),
    };
    const [total, matches] = await Promise.all([
      this.prisma.db.match.count({ where }),
      this.prisma.db.match.findMany({
        where,
        include: {
          homeTeam: { select: { id: true, name: true } },
          awayTeam: { select: { id: true, name: true } },
          season: { include: { competition: { select: { id: true, name: true, country: true } } } },
          prospectivePredictions: { include: predictionInclude },
          prospectiveOutcome: true,
        },
        orderBy: { kickoffTime: "asc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    return {
      data: matches.map((match) => ({
        id: match.id,
        kickoffTime: match.kickoffTime.toISOString(),
        kickoffPrecision: match.kickoffPrecision,
        status: match.status,
        competition: match.season.competition,
        season: { id: match.season.id, name: match.season.name },
        homeTeam: match.homeTeam,
        awayTeam: match.awayTeam,
        predictions: match.prospectivePredictions.map((prediction) => toSummary(prediction as PredictionRow)),
      })),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async upcomingOpportunities(): Promise<UpcomingPredictionReport> {
    const now = new Date();
    const matches = await this.prisma.db.match.findMany({
      where: {
        kickoffPrecision: "INSTANT",
        season: { name: CURRENT_SEASON, competition: { name: { in: LEAGUES } } },
        status: "SCHEDULED",
        kickoffTime: { gt: now },
      },
      select: {
        id: true,
        kickoffTime: true,
        kickoffPrecision: true,
        status: true,
        homeTeam: { select: { name: true } },
        awayTeam: { select: { name: true } },
        season: { select: { competition: { select: { name: true } } } },
        prospectivePredictions: {
          select: {
            policyName: true,
            timing: true,
            recordStatus: true,
            scheduledKickoffTime: true,
            model: { select: { name: true, version: true } },
          },
        },
      },
      orderBy: { kickoffTime: "asc" },
    });
    const report = buildUpcomingOpportunities({
      now,
      fixtures: matches.map((match) => ({
        matchId: match.id,
        competition: match.season.competition.name,
        homeTeam: match.homeTeam.name,
        awayTeam: match.awayTeam.name,
        kickoff: match.kickoffTime,
        kickoffPrecision: match.kickoffPrecision,
        status: match.status,
        targetLeague: true,
        predictions: match.prospectivePredictions.map((prediction) => ({
          policyName: prediction.policyName,
          timing: prediction.timing,
          recordStatus: prediction.recordStatus,
          scheduledKickoffTime: prediction.scheduledKickoffTime,
          modelName: prediction.model.name,
          modelVersion: prediction.model.version,
        })),
      })),
    });
    return {
      policyName: MANUAL_DAILY_POLICY,
      currentlyEligible: report.currentlyEligible,
      fixtures: report.fixtures,
      recommendation: report.recommendation,
      scheduledAutomatically: false,
    };
  }

  async list(query: PredictionQueryDto): Promise<Page<PredictionSummary>> {
    const where = this.where(query);
    const [total, rows] = await Promise.all([
      this.prisma.db.prospectivePrediction.count({ where }),
      this.prisma.db.prospectivePrediction.findMany({
        where,
        include: predictionInclude,
        orderBy: { createdAt: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    return {
      data: rows.map(toSummary),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async fixtures(query: FixtureGroupQueryDto): Promise<FixtureGroupPage> {
    const selection = await selectFixtureGroups(this.prisma.db, query);
    if (selection.keys.length === 0) {
      return {
        data: [],
        page: query.page,
        pageSize: query.pageSize,
        total: selection.total,
        totalPages: selection.totalPages,
        hasNext: selection.hasNext,
        hasPrevious: selection.hasPrevious,
        totalPredictionRows: selection.totalPredictionRows,
        countUnit: "fixture_groups",
      };
    }
    const rows = await this.prisma.db.prospectivePrediction.findMany({
      where: {
        origin: "PROSPECTIVE",
        OR: selection.keys.map((key) => ({
          matchId: key.matchId,
          policyName: key.policyName,
          scheduledKickoffTime: key.scheduledKickoff,
        })),
      },
      include: predictionInclude,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const grouped = new Map<string, PredictionRow[]>();
    for (const row of rows) {
      const key = groupKey(row.matchId, row.policyName, row.scheduledKickoffTime);
      grouped.set(key, [...(grouped.get(key) ?? []), row]);
    }
    return {
      data: selection.keys.map((key) => toGroup(grouped.get(groupKey(key.matchId, key.policyName, key.scheduledKickoff)) ?? [], query)),
      page: query.page,
      pageSize: query.pageSize,
      total: selection.total,
      totalPages: selection.totalPages,
      hasNext: selection.hasNext,
      hasPrevious: selection.hasPrevious,
      totalPredictionRows: selection.totalPredictionRows,
      countUnit: "fixture_groups",
    };
  }

  async summary(query: FixtureGroupQueryDto): Promise<ProspectiveLedgerSummary> {
    return selectLedgerSummary(this.prisma.db, query);
  }

  async get(id: string): Promise<PredictionSummary> {
    const row = await this.prisma.db.prospectivePrediction.findUnique({ where: { id }, include: predictionInclude });
    if (!row) {
      throw new NotFoundException("Prediction was not found");
    }
    return toSummary(row);
  }

  async models(): Promise<DeployedModelSummary[]> {
    const rows = await this.prisma.db.deployedModel.findMany({ orderBy: [{ name: "asc" }, { version: "asc" }] });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      version: row.version,
      datasetVariant: row.datasetVariant,
      featureSchemaVersion: row.featureSchemaVersion,
      artifactFingerprint: row.artifactFingerprint,
      frozenAt: row.frozenAt.toISOString(),
      trainingPeriod: row.trainingPeriod,
    }));
  }

  async evaluation(query: EvaluationQueryDto): Promise<ProspectiveEvaluationSummary> {
    const policyName = query.policy ?? "lead-24h";
    const rows = await this.prisma.db.prospectivePrediction.findMany({
      where: { origin: "PROSPECTIVE", policyName, timing: "ON_TIME", recordStatus: "ACTIVE" },
      include: predictionInclude,
    });
    const eligible = rows.filter((row) => row.match.prospectiveOutcome?.eligible === true);
    const pendingIds = new Set(
      rows
        .filter((row) => row.match.prospectiveOutcome == null || row.match.prospectiveOutcome.exclusionReason === "not_finished")
        .map((row) => row.matchId),
    );
    const pendingPredictionRows = rows.filter(
      (row) => row.match.prospectiveOutcome == null || row.match.prospectiveOutcome.exclusionReason === "not_finished",
    ).length;
    const eligibleIds = new Set(eligible.map((row) => row.matchId));
    const excluded = new Set(rows.map((row) => row.matchId)).size - eligibleIds.size - pendingIds.size;
    const byVersion = new Map<string, PredictionRow[]>();
    for (const row of eligible) {
      const key = `${row.model.name}\u0000${row.model.version}\u0000${predictionRole(row)}`;
      byVersion.set(key, [...(byVersion.get(key) ?? []), row]);
    }
    const versionsByMatch = new Map<string, Map<string, Set<string>>>();
    for (const row of eligible) {
      const families = versionsByMatch.get(row.matchId) ?? new Map<string, Set<string>>();
      const versions = families.get(row.model.name) ?? new Set<string>();
      versions.add(row.model.version);
      families.set(row.model.name, versions);
      versionsByMatch.set(row.matchId, families);
    }
    const comparisonIds = new Set<string>();
    let ambiguousModelVersions = 0;
    for (const [matchId, families] of versionsByMatch) {
      const xgboost = families.get("xgboost_c");
      const elo = families.get("elo");
      if (!xgboost || !elo) continue;
      if (xgboost.size > 1 || elo.size > 1) {
        ambiguousModelVersions += 1;
        continue;
      }
      comparisonIds.add(matchId);
    }
    const opportunities = await this.opportunityCounts(policyName);
    const unverifiedPredictions = rows.filter((row) => row.freshnessStatus === "UNVERIFIED").length;
    const stalePredictions = rows.filter((row) => row.freshnessStatus === "STALE").length;
    return {
      kind: "prospective",
      policyName,
      eligiblePredictions: eligible.length,
      completedMatches: eligibleIds.size,
      pending: pendingIds.size,
      pendingPredictionRows,
      excluded: Math.max(excluded, 0),
      ambiguousModelVersions,
      perModel: [...byVersion.entries()].map(([key, modelRows]) => {
        const [modelName, modelVersion, role] = key.split("\u0000");
        return {
          modelName: modelName ?? "",
          modelVersion: modelVersion || null,
          predictionRole: role === "SHADOW" ? "SHADOW" : "PRIMARY",
          policyName,
          matches: new Set(modelRows.map((row) => row.matchId)).size,
          predictionRows: modelRows.length,
          logLoss: logLoss(modelRows),
          brierScore: brier(modelRows),
          accuracy: accuracy(modelRows),
        };
      }),
      comparisonMatches: comparisonIds.size,
      unverifiedPredictions,
      stalePredictions,
      missedWindows: opportunities.MISSED,
      discoveredLate: opportunities.DISCOVERED_LATE,
      openWindows: opportunities.WINDOW_OPEN,
      superiorityEstablished: false,
      statement: "Stored prospective probabilities are not guaranteed outcomes, and this sample does not establish model superiority.",
    };
  }

  private async opportunityCounts(policyName: string): Promise<Record<"MISSED" | "DISCOVERED_LATE" | "WINDOW_OPEN", number>> {
    const matches = await this.prisma.db.match.findMany({
      where: {
        kickoffPrecision: "INSTANT",
        season: { name: CURRENT_SEASON, competition: { name: { in: LEAGUES } } },
      },
      select: {
        kickoffTime: true,
        status: true,
        observations: { select: { firstObservedAt: true }, orderBy: { firstObservedAt: "asc" }, take: 1 },
        prospectivePredictions: {
          where: { policyName, timing: "ON_TIME" },
          select: { policyName: true, timing: true, scheduledKickoffTime: true },
        },
      },
    });
    const counts = { MISSED: 0, DISCOVERED_LATE: 0, WINDOW_OPEN: 0 };
    const now = new Date();
    for (const match of matches) {
      const observedAt = match.observations[0]?.firstObservedAt ?? null;
      const state =
        policyName === MANUAL_DAILY_POLICY
          ? classifyManualDailyOpportunity({
              kickoff: match.kickoffTime,
              now,
              firstObservedAt: observedAt,
              status: match.status,
              predictions: match.prospectivePredictions,
              policyName,
            })
          : classifyOpportunity({
              kickoff: match.kickoffTime,
              now,
              firstObservedAt: observedAt,
              status: match.status,
              predictions: match.prospectivePredictions,
              policyName,
            });
      if (state === "MISSED" || state === "DISCOVERED_LATE") {
        counts[state] += 1;
      } else if (state === "WINDOW_OPEN" || state === "ELIGIBLE") {
        counts.WINDOW_OPEN += 1;
      }
    }
    return counts;
  }

  private where(query: PredictionQueryDto): Prisma.ProspectivePredictionWhereInput {
    return {
      origin: "PROSPECTIVE",
      ...(query.model ? { model: { name: query.model } } : {}),
      ...(query.status ? { recordStatus: query.status } : {}),
      ...(query.timing ? { timing: query.timing } : {}),
      ...(query.policy ? { policyName: query.policy } : {}),
      ...(query.from || query.to
        ? {
            scheduledKickoffTime: {
              ...(query.from ? { gte: new Date(query.from) } : {}),
              ...(query.to ? { lte: new Date(query.to) } : {}),
            },
          }
        : {}),
      ...(query.competitionId ? { match: { season: { competitionId: query.competitionId } } } : {}),
    };
  }
}

function groupKey(matchId: string, policyName: string, kickoff: Date): string {
  return `${matchId}|${policyName}|${kickoff.toISOString()}`;
}

function toGroup(rows: PredictionRow[], query: FixtureGroupQueryDto): PredictionFixtureGroup {
  const ordered = [...rows].sort((left, right) => {
    const model = left.model.name.localeCompare(right.model.name) || left.model.version.localeCompare(right.model.version);
    return model || left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id);
  });
  const first = ordered[0];
  if (!first) {
    throw new Error("Fixture group is empty");
  }
  const predictions = ordered.map((row) => ({ ...toSummary(row), matchesActiveFilter: matchesFilter(row, query) }));
  const outcome = first.match.prospectiveOutcome;
  const actual =
    outcome?.eligible && outcome.homeGoals !== null && outcome.awayGoals !== null
      ? { homeGoals: outcome.homeGoals, awayGoals: outcome.awayGoals }
      : null;
  const label = actual ? outcomeLabel(actual.homeGoals, actual.awayGoals) : null;
  const evaluationStatus = evaluationFor(first.match.status, outcome?.eligible ?? null, outcome?.exclusionReason ?? null);
  const active = predictions.filter((row) => row.recordStatus === "ACTIVE");
  const stored = new Set(active.map((row) => `${row.modelName} ${row.modelVersion}`));
  const superseded = predictions.filter((row) => row.recordStatus === "SUPERSEDED").length;
  const supersessionStatus: FixtureSupersessionStatus =
    predictions.length > 0 && superseded === predictions.length ? "superseded" : superseded > 0 ? "partially_superseded" : "active";
  return {
    groupId: groupKey(first.matchId, first.policyName, first.scheduledKickoffTime),
    matchId: first.matchId,
    competitionId: first.match.season.competition.id,
    competitionName: first.match.season.competition.name,
    seasonName: first.match.season.name,
    homeTeamName: first.match.homeTeam.name,
    awayTeamName: first.match.awayTeam.name,
    kickoffTime: first.match.kickoffTime.toISOString(),
    scheduledKickoffTime: first.scheduledKickoffTime.toISOString(),
    policyName: first.policyName,
    matchStatus: first.match.status,
    actualResult: actual,
    actualOutcome: label,
    pending: evaluationStatus === "pending",
    evaluationStatus,
    exclusionReason: outcome?.exclusionReason ?? null,
    predictionCount: predictions.length,
    activeModelCount: active.length,
    modelVersions: [...stored].sort(),
    missingModelVersions: TRACKED_MODELS.map(([name, version]) => `${name} ${version}`)
      .filter((versionLabel) => !stored.has(versionLabel))
      .sort(),
    dataFreshness: worstFreshness(active.map((row) => row.freshnessStatus)),
    supersessionStatus,
    predictions,
    comparison: evaluationStatus === "evaluated" && label ? comparisonFor(predictions, label) : [],
  };
}

function matchesFilter(row: PredictionRow, query: FixtureGroupQueryDto): boolean {
  if (query.model && row.model.name !== query.model) return false;
  if (query.modelVersion && row.model.version !== query.modelVersion) return false;
  if (query.role && predictionRole(row) !== query.role) return false;
  if (query.status && row.recordStatus !== query.status) return false;
  if (query.timing && row.timing !== query.timing) return false;
  return true;
}

function evaluationFor(
  status: PredictionRow["match"]["status"],
  eligible: boolean | null,
  exclusionReason: string | null,
): FixtureEvaluationStatus {
  if (eligible && (exclusionReason === null || exclusionReason === undefined)) return "evaluated";
  if (eligible) return "evaluated";
  if (status === "CANCELLED" || status === "ABANDONED" || (exclusionReason !== null && exclusionReason !== "not_finished")) {
    return "not_evaluable";
  }
  return "pending";
}

function worstFreshness(values: FreshnessStatus[]): FreshnessStatus | null {
  const order: FreshnessStatus[] = ["BLOCKED", "STALE", "MISSING", "UNVERIFIED", "FRESH"];
  for (const status of order) {
    if (values.includes(status)) return status;
  }
  return null;
}

function toSummary(row: PredictionRow): PredictionSummary {
  const outcome = row.match.prospectiveOutcome;
  const home = toNumber(row.homeWinProbability);
  const draw = toNumber(row.drawProbability);
  const away = toNumber(row.awayWinProbability);
  const actual =
    outcome?.eligible && outcome.homeGoals !== null && outcome.awayGoals !== null
      ? { homeGoals: outcome.homeGoals, awayGoals: outcome.awayGoals }
      : null;
  return {
    id: row.id,
    origin: "PROSPECTIVE",
    matchId: row.matchId,
    competitionName: row.match.season.competition.name,
    homeTeamName: row.match.homeTeam.name,
    awayTeamName: row.match.awayTeam.name,
    matchStatus: row.match.status,
    modelName: row.model.name,
    modelVersion: row.model.version,
    predictionRole: predictionRole(row),
    policyName: row.policyName,
    timing: row.timing,
    recordStatus: row.recordStatus,
    freshnessStatus: row.freshnessStatus,
    predictionReadiness: row.freshnessStatus === "BLOCKED" ? "BLOCKED" : row.freshnessStatus === "FRESH" ? "READY" : "DEGRADED",
    createdAt: row.createdAt.toISOString(),
    predictionCutoff: row.predictionCutoff.toISOString(),
    scheduledKickoffTime: row.scheduledKickoffTime.toISOString(),
    actualLeadHours: toNumber(row.actualLeadHours) ?? 0,
    homeWinProbability: home ?? 0,
    drawProbability: draw ?? 0,
    awayWinProbability: away ?? 0,
    actualResult: actual,
    actualOutcome: actual ? outcomeLabel(actual.homeGoals, actual.awayGoals) : null,
    resultStatus: outcome?.status ?? null,
    evaluationEligible: outcome ? outcome.eligible : null,
  };
}

function comparisonFor(predictions: PredictionSummary[], label: "H" | "D" | "A"): FixtureModelComparison[] {
  const active = predictions.filter((row) => row.recordStatus === "ACTIVE" && row.timing === "ON_TIME");
  return active.map((row) => {
    const scored = scorePrediction([row.homeWinProbability, row.drawProbability, row.awayWinProbability], label);
    return {
      modelName: row.modelName,
      modelVersion: row.modelVersion,
      predictionRole: row.predictionRole,
      policyName: row.policyName,
      logLoss: scored.logLoss,
      brierScore: scored.brierScore,
      argmax: scored.argmax,
      correct: scored.correct,
      createdAt: row.createdAt,
      actualLeadHours: row.actualLeadHours,
      freshnessStatus: row.freshnessStatus,
    };
  });
}

function predictionRole(row: PredictionRow): "PRIMARY" | "SHADOW" {
  const provenance = row.provenance;
  if (provenance && typeof provenance === "object" && !Array.isArray(provenance)) {
    const role = (provenance as { prediction_role?: string }).prediction_role;
    if (role === "SHADOW" || role === "PRIMARY") return role;
  }
  const detail = row.freshnessDetail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const role = (detail as { prediction_role?: string }).prediction_role;
    if (role === "SHADOW" || role === "PRIMARY") return role;
  }
  return "PRIMARY";
}

function observedClass(row: PredictionRow): number | null {
  const outcome = row.match.prospectiveOutcome;
  if (!outcome?.eligible || outcome.homeGoals === null || outcome.awayGoals === null) {
    return null;
  }
  if (outcome.homeGoals > outcome.awayGoals) return 0;
  if (outcome.homeGoals < outcome.awayGoals) return 2;
  return 1;
}

function probabilities(row: PredictionRow): [number, number, number] | null {
  const values: [number, number, number] = [
    toNumber(row.homeWinProbability) ?? Number.NaN,
    toNumber(row.drawProbability) ?? Number.NaN,
    toNumber(row.awayWinProbability) ?? Number.NaN,
  ];
  if (values.some((value) => !Number.isFinite(value))) {
    return null;
  }
  return values;
}

function logLoss(rows: PredictionRow[]): number | null {
  const losses: number[] = [];
  for (const row of rows) {
    const index = observedClass(row);
    const values = probabilities(row);
    if (index === null || values === null) continue;
    const probability = values[index];
    if (probability === undefined) continue;
    losses.push(-Math.log(Math.min(1, Math.max(probability, 1e-15))));
  }
  if (losses.length === 0) return null;
  return losses.reduce((sum, value) => sum + value, 0) / losses.length;
}

function brier(rows: PredictionRow[]): number | null {
  const scores: number[] = [];
  for (const row of rows) {
    const index = observedClass(row);
    const values = probabilities(row);
    if (index === null || values === null) continue;
    scores.push(values.reduce((sum, value, position) => sum + (value - (position === index ? 1 : 0)) ** 2, 0));
  }
  if (scores.length === 0) return null;
  return scores.reduce((sum, value) => sum + value, 0) / scores.length;
}

function accuracy(rows: PredictionRow[]): number | null {
  let correct = 0;
  let total = 0;
  for (const row of rows) {
    const index = observedClass(row);
    const values = probabilities(row);
    if (index === null || values === null) continue;
    total += 1;
    const predicted = values[0] >= values[1] && values[0] >= values[2] ? 0 : values[1] >= values[2] ? 1 : 2;
    if (predicted === index) correct += 1;
  }
  if (total === 0) return null;
  return correct / total;
}
