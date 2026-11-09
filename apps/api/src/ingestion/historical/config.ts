import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const seasonNameSchema = z
  .string()
  .regex(/^\d{4}\/\d{4}$/, "Season names use YYYY/YYYY, for example 2016/2017");

const competitionSchema = z.union([
  z.string().trim().min(1),
  z
    .object({
      name: z.string().trim().min(1),
      country: z.string().trim().min(1).optional(),
    })
    .strict(),
]);

const historicalImportSchema = z
  .object({
    provider: z.literal("footystats"),
    competitions: z.array(competitionSchema).min(1),
    startSeason: seasonNameSchema,
    endSeason: seasonNameSchema,
    includeMatchStatistics: z.boolean().default(true),
    includeTeamStatistics: z.boolean().default(true),
    includePlayerStatistics: z.boolean().default(false),
    includeOdds: z.boolean().default(true),
    dryRun: z.boolean().default(true),
    batchSize: z.number().int().min(1).max(1000).default(1000),
    maxConcurrency: z.number().int().min(1).max(4).default(1),
    minIntervalMs: z.number().int().min(0).max(60_000).default(350),
    timeoutMs: z.number().int().min(1000).max(120_000).default(20_000),
    maxRetries: z.number().int().min(1).max(8).default(3),
  })
  .strict();

export interface CompetitionSelector {
  name: string;
  country: string | null;
}

export interface HistoricalImportConfig {
  provider: "footystats";
  competitions: CompetitionSelector[];
  startSeason: string;
  endSeason: string;
  includeMatchStatistics: boolean;
  includeTeamStatistics: boolean;
  includePlayerStatistics: boolean;
  includeOdds: boolean;
  dryRun: boolean;
  batchSize: number;
  maxConcurrency: number;
  minIntervalMs: number;
  timeoutMs: number;
  maxRetries: number;
}

export type HistoricalDataCategory =
  | "MATCHES"
  | "MATCH_STATISTICS"
  | "TEAM_STATISTICS"
  | "ODDS"
  | "PLAYER_STATISTICS"
  | "MATCH_LINEUPS";

export function parseHistoricalImportConfig(input: unknown): HistoricalImportConfig {
  const parsed = historicalImportSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
    throw new Error(`Historical import configuration is invalid: ${details}`);
  }
  const start = seasonStartYear(parsed.data.startSeason);
  const end = seasonStartYear(parsed.data.endSeason);
  if (seasonEndYear(parsed.data.startSeason) !== start + 1 || seasonEndYear(parsed.data.endSeason) !== end + 1) {
    throw new Error("Historical import seasons must be consecutive pairs such as 2016/2017");
  }
  if (start > end) {
    throw new Error("startSeason must be the same as or earlier than endSeason");
  }
  return {
    provider: "footystats",
    competitions: parsed.data.competitions.map((competition) =>
      typeof competition === "string"
        ? { name: competition, country: null }
        : { name: competition.name, country: competition.country ?? null },
    ),
    startSeason: parsed.data.startSeason,
    endSeason: parsed.data.endSeason,
    includeMatchStatistics: parsed.data.includeMatchStatistics,
    includeTeamStatistics: parsed.data.includeTeamStatistics,
    includePlayerStatistics: parsed.data.includePlayerStatistics,
    includeOdds: parsed.data.includeOdds,
    dryRun: parsed.data.dryRun,
    batchSize: parsed.data.batchSize,
    maxConcurrency: parsed.data.maxConcurrency,
    minIntervalMs: parsed.data.minIntervalMs,
    timeoutMs: parsed.data.timeoutMs,
    maxRetries: parsed.data.maxRetries,
  };
}

export async function readHistoricalImportConfig(filePath: string): Promise<HistoricalImportConfig> {
  const text = await readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Historical import configuration is not valid JSON: ${filePath}`);
  }
  return parseHistoricalImportConfig(parsed);
}

export function requestedCategories(config: HistoricalImportConfig): HistoricalDataCategory[] {
  const categories: HistoricalDataCategory[] = ["MATCHES"];
  if (config.includeMatchStatistics) {
    categories.push("MATCH_STATISTICS");
  }
  if (config.includeTeamStatistics) {
    categories.push("TEAM_STATISTICS");
  }
  if (config.includeOdds) {
    categories.push("ODDS");
  }
  if (config.includePlayerStatistics) {
    categories.push("PLAYER_STATISTICS");
  }
  return categories;
}

/**
 * Identity of the data selection. Request pacing is intentionally excluded so a
 * timeout change can resume the same checkpoints.
 */
export function configFingerprint(config: HistoricalImportConfig): string {
  const payload = {
    provider: config.provider,
    competitions: config.competitions
      .map((competition) => ({ name: competition.name, country: competition.country }))
      .sort((left, right) => `${left.country ?? ""}:${left.name}`.localeCompare(`${right.country ?? ""}:${right.name}`)),
    startSeason: config.startSeason,
    endSeason: config.endSeason,
    includeMatchStatistics: config.includeMatchStatistics,
    includeTeamStatistics: config.includeTeamStatistics,
    includePlayerStatistics: config.includePlayerStatistics,
    includeOdds: config.includeOdds,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function seasonNamesInRange(startSeason: string, endSeason: string): string[] {
  const names: string[] = [];
  for (let year = seasonStartYear(startSeason); year <= seasonStartYear(endSeason); year += 1) {
    names.push(`${year}/${year + 1}`);
  }
  return names;
}

export function seasonInRange(name: string, startSeason: string, endSeason: string): boolean {
  if (!/^\d{4}\/\d{4}$/.test(name)) {
    return false;
  }
  const year = seasonStartYear(name);
  return year >= seasonStartYear(startSeason) && year <= seasonStartYear(endSeason);
}

export function seasonStartYear(name: string): number {
  const match = /^(\d{4})\/(\d{4})$/.exec(name);
  if (!match) {
    throw new Error(`Season ${name} is not in YYYY/YYYY form`);
  }
  return Number(match[1]);
}

function seasonEndYear(name: string): number {
  return Number(name.slice(5));
}

/**
 * FootyStats league-list does not publish a competition id. This key is an
 * application identifier built from the provider's country and league_name.
 * It is not a numeric provider id and must not be sent as season_id.
 */
export function competitionExternalId(country: string, leagueName: string): string {
  return `${country}::${leagueName}`;
}
