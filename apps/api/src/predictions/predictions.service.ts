import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@football-analytics/database";
import type {
  DeployedModelSummary,
  Page,
  PredictionSummary,
  ProspectiveEvaluationSummary,
  UpcomingFixture,
} from "@football-analytics/shared";
import { toNumber } from "../common/map.js";
import { PrismaService } from "../database/prisma.service.js";
import type { EvaluationQueryDto, PredictionQueryDto, UpcomingQueryDto } from "./prediction-query.dto.js";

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
          prospectivePredictions: { include: { model: true, match: { include: { prospectiveOutcome: true } } } },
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
    const pending = rows.filter((row) => row.match.prospectiveOutcome == null || row.match.prospectiveOutcome.exclusionReason === "not_finished").length;
    const excluded = rows.length - eligible.length - pending;
    const byModel = new Map<string, PredictionRow[]>();
    for (const row of eligible) {
      const name = row.model.name;
      byModel.set(name, [...(byModel.get(name) ?? []), row]);
    }
    const comparisonIds = new Set<string>();
    const idsByModel = new Map<string, Set<string>>();
    for (const row of eligible) {
      const set = idsByModel.get(row.model.name) ?? new Set<string>();
      set.add(row.matchId);
      idsByModel.set(row.model.name, set);
    }
    const xgboost = idsByModel.get("xgboost_c") ?? new Set<string>();
    const elo = idsByModel.get("elo") ?? new Set<string>();
    for (const matchId of xgboost) {
      if (elo.has(matchId)) {
        comparisonIds.add(matchId);
      }
    }
    return {
      kind: "prospective",
      policyName,
      eligiblePredictions: eligible.length,
      completedMatches: new Set(eligible.map((row) => row.matchId)).size,
      pending,
      excluded: Math.max(excluded, 0),
      perModel: [...byModel.entries()].map(([modelName, modelRows]) => ({
        modelName,
        matches: modelRows.length,
        logLoss: logLoss(modelRows),
        brierScore: brier(modelRows),
        accuracy: accuracy(modelRows),
      })),
      comparisonMatches: comparisonIds.size,
      superiorityEstablished: false,
      statement: "Stored prospective probabilities are not guaranteed outcomes, and this sample does not establish model superiority.",
    };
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

function toSummary(row: PredictionRow): PredictionSummary {
  const outcome = row.match.prospectiveOutcome;
  const home = toNumber(row.homeWinProbability);
  const draw = toNumber(row.drawProbability);
  const away = toNumber(row.awayWinProbability);
  return {
    id: row.id,
    origin: "PROSPECTIVE",
    modelName: row.model.name,
    modelVersion: row.model.version,
    policyName: row.policyName,
    timing: row.timing,
    recordStatus: row.recordStatus,
    freshnessStatus: row.freshnessStatus,
    createdAt: row.createdAt.toISOString(),
    predictionCutoff: row.predictionCutoff.toISOString(),
    scheduledKickoffTime: row.scheduledKickoffTime.toISOString(),
    homeWinProbability: home ?? 0,
    drawProbability: draw ?? 0,
    awayWinProbability: away ?? 0,
    actualResult:
      outcome?.eligible && outcome.homeGoals !== null && outcome.awayGoals !== null
        ? { homeGoals: outcome.homeGoals, awayGoals: outcome.awayGoals }
        : null,
    resultStatus: outcome?.status ?? null,
    evaluationEligible: outcome ? outcome.eligible : null,
  };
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
