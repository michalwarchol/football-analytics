import { Inject, Injectable, ServiceUnavailableException } from "@nestjs/common";
import type { HealthResponse } from "@football-analytics/shared";
import { PrismaService } from "../database/prisma.service.js";

@Injectable()
export class HealthService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async check(): Promise<HealthResponse> {
    try {
      await this.prisma.db.$queryRaw`SELECT 1`;
      return {
        status: "ok",
        database: "up",
        timestamp: new Date().toISOString(),
        service: "football-analytics-api",
      };
    } catch {
      throw new ServiceUnavailableException({
        status: "degraded",
        database: "down",
        timestamp: new Date().toISOString(),
        service: "football-analytics-api",
      });
    }
  }
}
