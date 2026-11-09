import { readFile } from "node:fs/promises";
import { z } from "zod";

const seasonNameSchema = z.string().regex(/^\d{4}\/\d{4}$/);

const currentSeasonSchema = z
  .object({
    provider: z.literal("footystats"),
    season: seasonNameSchema,
    leagues: z
      .array(
        z
          .object({
            name: z.string().trim().min(1),
            country: z.string().trim().min(1),
          })
          .strict(),
      )
      .min(1),
    cups: z.array(z.string().trim().min(1)),
    includeMatchStatistics: z.boolean(),
    includeTeamStatistics: z.boolean(),
    includePlayerStatistics: z.boolean(),
    includeOdds: z.boolean(),
    dryRun: z.boolean(),
    refreshCompleted: z.boolean(),
    batchSize: z.number().int().min(1).max(1000),
    maxConcurrency: z.number().int().min(1).max(4),
    minIntervalMs: z.number().int().min(0).max(60_000),
    timeoutMs: z.number().int().min(1000).max(120_000),
    maxRetries: z.number().int().min(1).max(8),
    leagueManifest: z.string().trim().min(1),
    cupManifest: z.string().trim().min(1),
    playerIngestion: z
      .object({
        enabled: z.boolean(),
      })
      .strict()
      .default({ enabled: false }),
  })
  .strict();

export type CurrentSeasonConfig = z.infer<typeof currentSeasonSchema>;

export function parseCurrentSeasonConfig(input: unknown): CurrentSeasonConfig {
  const parsed = currentSeasonSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ");
    throw new Error(`Current-season configuration is invalid: ${details}`);
  }
  if (parsed.data.includePlayerStatistics) {
    throw new Error(
      "includePlayerStatistics stays false on the match sync. Player requests use config/player-ingestion.json and pnpm data:players:sync --execute.",
    );
  }
  return parsed.data;
}

export async function readCurrentSeasonConfig(filePath: string): Promise<CurrentSeasonConfig> {
  const text = await readFile(filePath, "utf8");
  return parseCurrentSeasonConfig(JSON.parse(text) as unknown);
}
