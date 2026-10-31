import { Inject, Injectable } from "@nestjs/common";
import type { DataSourceSummary, IngestionRunSummary, Page } from "@football-analytics/shared";
import { PaginationQueryDto } from "../common/pagination.dto.js";
import { PrismaService } from "../database/prisma.service.js";

@Injectable()
export class DataSourcesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async list(): Promise<DataSourceSummary[]> {
    const sources = await this.prisma.db.dataSource.findMany({
      orderBy: { name: "asc" },
      include: {
        _count: { select: { ingestionRuns: true } },
        ingestionRuns: { orderBy: { startedAt: "desc" }, take: 1 },
      },
    });
    return sources.map((source) => {
      const last = source.ingestionRuns[0];
      return {
        id: source.id,
        name: source.name,
        identifier: source.identifier,
        description: source.description,
        ingestionRunCount: source._count.ingestionRuns,
        lastRun: last ? toRun(last, source) : null,
      };
    });
  }

  async runs(query: PaginationQueryDto): Promise<Page<IngestionRunSummary>> {
    const [total, runs] = await Promise.all([
      this.prisma.db.dataIngestionRun.count(),
      this.prisma.db.dataIngestionRun.findMany({
        orderBy: { startedAt: "desc" },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: { dataSource: true },
      }),
    ]);
    return {
      data: runs.map((run) => toRun(run, run.dataSource)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }
}

function toRun(
  run: {
    id: string;
    dataSourceId: string;
    status: IngestionRunSummary["status"];
    startedAt: Date;
    completedAt: Date | null;
    processedRecords: number;
    insertedRecords: number;
    updatedRecords: number;
    skippedRecords: number;
    failedRecords: number;
    errorMessage: string | null;
  },
  source: { identifier: string; name: string },
): IngestionRunSummary {
  return {
    id: run.id,
    dataSourceId: run.dataSourceId,
    dataSourceIdentifier: source.identifier,
    dataSourceName: source.name,
    status: run.status,
    startedAt: run.startedAt.toISOString(),
    completedAt: run.completedAt?.toISOString() ?? null,
    processedRecords: run.processedRecords,
    insertedRecords: run.insertedRecords,
    updatedRecords: run.updatedRecords,
    skippedRecords: run.skippedRecords,
    failedRecords: run.failedRecords,
    errorMessage: run.errorMessage,
  };
}
