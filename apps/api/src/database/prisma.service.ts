import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { PrismaClient, createPrismaClient } from "@football-analytics/database";

@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly db: PrismaClient = createPrismaClient();

  async onModuleDestroy(): Promise<void> {
    await this.db.$disconnect();
  }
}
