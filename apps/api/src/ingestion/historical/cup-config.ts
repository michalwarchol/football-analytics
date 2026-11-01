import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { CompetitionCategory, CompetitionType } from "@football-analytics/shared";
import { seasonStartYear, type HistoricalImportConfig } from "./config.js";

const seasonNameSchema = z.string().regex(/^\d{4}\/\d{4}$/);

const catalogEntrySchema = z
  .object({
    internalName: z.string().trim().min(1),
    category: z.enum([
      "DOMESTIC_LEAGUE",
      "DOMESTIC_CUP",
      "DOMESTIC_LEAGUE_CUP",
      "EUROPEAN_CUP",
      "EUROPEAN_QUALIFICATION",
      "DOMESTIC_SUPER_CUP",
      "OTHER",
    ]),
    providerType: z.enum(["LEAGUE", "CUP", "INTERNATIONAL", "OTHER"]),
    predictionTarget: z.boolean(),
    historicalContext: z.boolean(),
    nameAliases: z.array(z.string().trim().min(1)).min(1),
    country: z.string().trim().min(1).nullable(),
    existsFromSeason: seasonNameSchema,
    selectedForCupImport: z.boolean(),
  })
  .strict();

const catalogSchema = z
  .object({
    version: z.string().trim().min(1),
    entries: z.array(catalogEntrySchema).min(1),
  })
  .strict();

const cupImportSchema = z
  .object({
    provider: z.literal("footystats"),
    catalogFile: z.string().trim().min(1),
    startSeason: seasonNameSchema,
    endSeason: seasonNameSchema,
    includeMatchStatistics: z.boolean().default(true),
    includeTeamStatistics: z.boolean().default(false),
    includePlayerStatistics: z.boolean().default(false),
    includeOdds: z.boolean().default(false),
    dryRun: z.boolean().default(true),
    selectedCompetitions: z.array(z.string().trim().min(1)).min(1),
    batchSize: z.number().int().min(1).max(1000).default(1000),
    maxConcurrency: z.number().int().min(1).max(4).default(1),
    minIntervalMs: z.number().int().min(0).max(60_000).default(350),
    timeoutMs: z.number().int().min(1000).max(120_000).default(20_000),
    maxRetries: z.number().int().min(1).max(8).default(3),
  })
  .strict();

export interface CompetitionCatalogEntry {
  internalName: string;
  category: CompetitionCategory;
  providerType: CompetitionType;
  predictionTarget: boolean;
  historicalContext: boolean;
  nameAliases: string[];
  country: string | null;
  existsFromSeason: string;
  selectedForCupImport: boolean;
}

export interface CompetitionCatalog {
  version: string;
  entries: CompetitionCatalogEntry[];
}

export interface CupImportConfig {
  provider: "footystats";
  catalogFile: string;
  startSeason: string;
  endSeason: string;
  includeMatchStatistics: boolean;
  includeTeamStatistics: boolean;
  includePlayerStatistics: boolean;
  includeOdds: boolean;
  dryRun: boolean;
  selectedCompetitions: string[];
  batchSize: number;
  maxConcurrency: number;
  minIntervalMs: number;
  timeoutMs: number;
  maxRetries: number;
}

export function parseCompetitionCatalog(input: unknown): CompetitionCatalog {
  const parsed = catalogSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "catalog"}: ${issue.message}`).join("; ");
    throw new Error(`Competition catalog is invalid: ${details}`);
  }
  const names = new Set<string>();
  for (const entry of parsed.data.entries) {
    if (names.has(entry.internalName)) {
      throw new Error(`Competition catalog repeats ${entry.internalName}`);
    }
    names.add(entry.internalName);
    if (seasonStartYear(entry.existsFromSeason) + 1 !== Number(entry.existsFromSeason.slice(5))) {
      throw new Error(`existsFromSeason ${entry.existsFromSeason} must be a consecutive pair`);
    }
  }
  return parsed.data;
}

export function parseCupImportConfig(input: unknown): CupImportConfig {
  const parsed = cupImportSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
    throw new Error(`Cup import configuration is invalid: ${details}`);
  }
  if (seasonStartYear(parsed.data.startSeason) > seasonStartYear(parsed.data.endSeason)) {
    throw new Error("startSeason must be the same as or earlier than endSeason");
  }
  return parsed.data;
}

export async function readJsonFile(filePath: string): Promise<unknown> {
  const text = await readFile(filePath, "utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Configuration is not valid JSON: ${filePath}`);
  }
}

export function historicalConfigForCups(
  config: CupImportConfig,
  competitions: Array<{ name: string; country: string }>,
): HistoricalImportConfig {
  if (competitions.length === 0) {
    throw new Error("Cup import has no matched competitions to plan");
  }
  return {
    provider: "footystats",
    competitions: competitions.map((competition) => ({ name: competition.name, country: competition.country })),
    startSeason: config.startSeason,
    endSeason: config.endSeason,
    includeMatchStatistics: config.includeMatchStatistics,
    includeTeamStatistics: config.includeTeamStatistics,
    includePlayerStatistics: config.includePlayerStatistics,
    includeOdds: config.includeOdds,
    dryRun: true,
    batchSize: config.batchSize,
    maxConcurrency: config.maxConcurrency,
    minIntervalMs: config.minIntervalMs,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
  };
}
