import { createPrismaClient } from "@football-analytics/database";
import { TEAM_CATEGORIES, resolveTeamMapping, type TeamCategory, type TeamResolutionDecision } from "../ingestion/entity-resolution.js";
import { jsonLogger } from "../ingestion/types.js";

function readArg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return process.argv[index + 1];
}

function requireArg(name: string): string {
  const value = readArg(name);
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

const prisma = createPrismaClient();

try {
  const categoryValue = readArg("--category");
  if (categoryValue && !TEAM_CATEGORIES.includes(categoryValue as TeamCategory)) {
    throw new Error(`--category must be one of ${TEAM_CATEGORIES.join(", ")}`);
  }
  const linkId = readArg("--link");
  const decision: TeamResolutionDecision = linkId
    ? { type: "link", teamId: linkId }
    : process.argv.includes("--create")
      ? { type: "create" }
      : { type: "inspect" };
  const source = await prisma.dataSource.findUnique({ where: { identifier: requireArg("--source") } });
  if (!source) {
    throw new Error("Data source was not found. Seed providers before resolving a team.");
  }
  const result = await resolveTeamMapping(prisma, {
    dataSourceId: source.id,
    externalId: requireArg("--external-id"),
    team: {
      name: requireArg("--name"),
      country: readArg("--country") ?? null,
      category: (categoryValue as TeamCategory | undefined) ?? null,
      competitionId: readArg("--competition-id") ?? null,
    },
    decision,
  });
  jsonLogger.info("Team resolution finished", { ...result });
  if (result.status === "conflict" || result.status === "ambiguous" || result.status === "not_found") {
    process.exitCode = 2;
  }
} catch (error) {
  jsonLogger.error(error instanceof Error ? error.message : "Team resolution failed");
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
