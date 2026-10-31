import { createPrismaClient } from "../src/client.ts";

const dataSources = [
  {
    identifier: "footystats",
    name: "FootyStats",
    description:
      "FootyStats soccer data API (api.football-data-api.com). The public demonstration key \"example\" only returns the Premier League 2018/2019 sample (season id 1625). That sample is not a live feed.",
  },
  {
    identifier: "statsbomb",
    name: "StatsBomb Open Data",
    description:
      "StatsBomb Open Data JSON. Free for research and genuine football analytics interest. Published work must credit StatsBomb. Event-level files are not imported in this phase.",
  },
  {
    identifier: "api-football",
    name: "API-Football",
    description:
      "Reserved provider identifier. No client is implemented in phase 1 and no API key is required.",
  },
  {
    identifier: "football-data-co-uk",
    name: "Football-Data.co.uk",
    description:
      "Manual CSV imports of match results. This project does not download or scrape football-data.co.uk.",
  },
  {
    identifier: "manual",
    name: "Manual import",
    description: "Records entered from a local file with an explicit column mapping.",
  },
] as const;

const prisma = createPrismaClient();

try {
  for (const source of dataSources) {
    await prisma.dataSource.upsert({
      where: { identifier: source.identifier },
      update: { name: source.name, description: source.description },
      create: source,
    });
  }
  console.log(`Seeded ${dataSources.length} data sources.`);
} finally {
  await prisma.$disconnect();
}
