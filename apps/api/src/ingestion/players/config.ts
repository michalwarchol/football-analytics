import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";

const seasonNameSchema = z.string().regex(/^\d{4}\/\d{4}$/);

const playerIngestionSchema = z
  .object({
    provider: z.literal("footystats"),
    enabled: z.boolean().default(false),
    competitions: z.array(z.object({ name: z.string().trim().min(1), country: z.string().trim().min(1) }).strict()).default([]),
    seasons: z.array(seasonNameSchema).default([]),
    includeStats: z.boolean().default(true),
    includeIndividualPlayers: z.boolean().default(false),
    includeMatchDetails: z.boolean().default(false),
    matchDetailsPath: z.string().trim().min(1).nullable().default(null),
    historicalSnapshots: z.boolean().default(false),
    snapshotsPerSeason: z.number().int().min(1).max(12).default(1),
    maxRequests: z.number().int().min(1).max(500).default(5),
    maxPages: z.number().int().min(1).max(50).default(1),
    maxCompetitions: z.number().int().min(1).max(5).default(1),
    maxSeasons: z.number().int().min(1).max(10).default(1),
    maxRetries: z.number().int().min(1).max(8).default(3),
    minIntervalMs: z.number().int().min(0).max(60_000).default(350),
    timeoutMs: z.number().int().min(1000).max(120_000).default(20_000),
    refreshCompleted: z.boolean().default(false),
    leagueManifest: z.string().trim().min(1).default("data/footystats/season-discovery.json"),
    currentManifest: z.string().trim().min(1).default("data/footystats/current-season-discovery.json"),
    currentSeason: seasonNameSchema.default("2026/2027"),
  })
  .strict();

export type PlayerIngestionConfig = z.infer<typeof playerIngestionSchema>;

export function parsePlayerIngestionConfig(input: unknown): PlayerIngestionConfig {
  const parsed = playerIngestionSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
    throw new Error(`Player ingestion configuration is invalid: ${details}`);
  }
  if (parsed.data.includeMatchDetails && !parsed.data.matchDetailsPath) {
    throw new Error("includeMatchDetails requires matchDetailsPath. The match-details path is not confirmed and the default import does not call it.");
  }
  if (parsed.data.historicalSnapshots) {
    throw new Error("historicalSnapshots stays off until max_time semantics are verified. No historical snapshot request is sent.");
  }
  return parsed.data;
}

export async function readPlayerIngestionConfig(filePath: string): Promise<PlayerIngestionConfig> {
  const text = await readFile(filePath, "utf8");
  return parsePlayerIngestionConfig(JSON.parse(text) as unknown);
}

export function playerConfigFingerprint(config: PlayerIngestionConfig): string {
  const payload = {
    provider: config.provider,
    competitions: [...config.competitions].sort((left, right) => `${left.country}:${left.name}`.localeCompare(`${right.country}:${right.name}`)),
    seasons: [...config.seasons].sort(),
    includeStats: config.includeStats,
    includeIndividualPlayers: config.includeIndividualPlayers,
    includeMatchDetails: config.includeMatchDetails,
    matchDetailsPath: config.matchDetailsPath,
    maxPages: config.maxPages,
    currentSeason: config.currentSeason,
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function playerSyncPermitted(input: {
  currentSeasonEnabled: boolean;
  playerConfigEnabled: boolean;
  execute: boolean;
  fromDaily: boolean;
}): boolean {
  if (!input.execute || !input.playerConfigEnabled) {
    return false;
  }
  if (input.fromDaily && !input.currentSeasonEnabled) {
    return false;
  }
  return true;
}
