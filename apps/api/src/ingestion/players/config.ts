import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { TARGET_LEAGUES } from "./fields.js";

const seasonNameSchema = z.string().regex(/^\d{4}\/\d{4}$/);
const competitionSchema = z.object({ name: z.string().trim().min(1), country: z.string().trim().min(1) }).strict();

const playerIngestionSchema = z
  .object({
    provider: z.literal("footystats"),
    enabled: z.boolean().default(false),
    competitions: z.array(competitionSchema).max(5).default([]),
    seasons: z.array(seasonNameSchema).max(11).default([]),
    includeStats: z.boolean().default(true),
    includeIndividualPlayers: z.boolean().default(false),
    includeMatchDetails: z.boolean().default(false),
    matchDetailsPath: z.string().trim().min(1).nullable().default(null),
    historicalSnapshots: z.boolean().default(false),
    snapshotsPerSeason: z.number().int().min(1).max(12).default(1),
    maxRequests: z.number().int().min(1).max(500).default(5),
    maxPages: z.number().int().min(1).max(50).default(1),
    maxCompetitions: z.number().int().min(1).max(5).default(1),
    maxSeasons: z.number().int().min(1).max(11).default(1),
    maxRetries: z.number().int().min(1).max(8).default(3),
    minIntervalMs: z.number().int().min(0).max(60_000).default(350),
    timeoutMs: z.number().int().min(1000).max(120_000).default(20_000),
    refreshCompleted: z.boolean().default(false),
    leagueManifest: z.string().trim().min(1).default("data/footystats/season-discovery.json"),
    currentManifest: z.string().trim().min(1).default("data/footystats/current-season-discovery.json"),
    currentSeason: seasonNameSchema.default("2026/2027"),
  })
  .strict()
  .superRefine((data, context) => {
    const competitionKeys = data.competitions.map((competition) => `${competition.country}\u0000${competition.name}`);
    if (new Set(competitionKeys).size !== competitionKeys.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["competitions"], message: "Duplicate competitions are not allowed." });
    }
    if (new Set(data.seasons).size !== data.seasons.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["seasons"], message: "Duplicate seasons are not allowed." });
    }
    for (const competition of data.competitions) {
      const supported = TARGET_LEAGUES.some((league) => league.name === competition.name && league.country === competition.country);
      if (!supported) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["competitions"],
          message: `Unsupported competition ${competition.name} (${competition.country}). Player ingestion accepts the five domestic leagues only.`,
        });
      }
    }
  });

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

export class PlayerScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlayerScopeError";
  }
}

export interface PlayerCommandSelection {
  execute: boolean;
  configPath?: string;
  leagues: string[];
  seasons: string[];
}

export function parsePlayerSelectionArgs(argv: string[]): PlayerCommandSelection {
  const args = [...argv];
  while (args[0] === "--") {
    args.shift();
  }
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      execute: { type: "boolean", default: false },
      league: { type: "string", multiple: true },
      season: { type: "string", multiple: true },
    },
  });
  return {
    execute: values.execute ?? false,
    configPath: values.config,
    leagues: unique(values.league ?? []),
    seasons: unique(values.season ?? []),
  };
}

export function scopePlayerIngestionConfig(
  config: PlayerIngestionConfig,
  selection: { leagues?: string[]; seasons?: string[] },
): PlayerIngestionConfig {
  const leagues = unique(selection.leagues ?? []);
  const seasons = unique(selection.seasons ?? []);
  if (leagues.length === 0 && seasons.length === 0) {
    return config;
  }
  const competitions = leagues.length === 0 ? config.competitions : competitionsNamed(config, leagues);
  const selectedSeasons = seasons.length === 0 ? config.seasons : seasonsNamed(config, seasons);
  if (leagues.length > 0 && competitions.length > config.maxCompetitions) {
    throw new PlayerScopeError(
      `The request selects ${competitions.length} competitions, above maxCompetitions ${config.maxCompetitions}. Raise maxCompetitions to authorize this batch, or pass fewer --league values. No provider request was sent.`,
    );
  }
  if (seasons.length > 0 && selectedSeasons.length > config.maxSeasons) {
    throw new PlayerScopeError(
      `The request selects ${selectedSeasons.length} seasons, above maxSeasons ${config.maxSeasons}. Raise maxSeasons to authorize this batch, or pass fewer --season values. No provider request was sent.`,
    );
  }
  if (leagues.length > 0 && seasons.length === 0 && config.seasons.length > config.maxSeasons) {
    throw new PlayerScopeError(
      `${competitions.map((competition) => competition.name).join(", ")} has ${config.seasons.length} configured seasons, above maxSeasons ${config.maxSeasons}. Pass --season for each season to import, or raise maxSeasons. The import was not expanded to every configured season. No provider request was sent.`,
    );
  }
  if (seasons.length > 0 && leagues.length === 0 && config.competitions.length > config.maxCompetitions) {
    throw new PlayerScopeError(
      `Season ${selectedSeasons.join(", ")} matches ${config.competitions.length} configured competitions, above maxCompetitions ${config.maxCompetitions}. Pass --league for each league to import, or raise maxCompetitions. The import was not expanded to every configured league. No provider request was sent.`,
    );
  }
  return { ...config, competitions, seasons: selectedSeasons };
}

function competitionsNamed(config: PlayerIngestionConfig, leagues: string[]): PlayerIngestionConfig["competitions"] {
  const selected: PlayerIngestionConfig["competitions"] = [];
  for (const league of leagues) {
    const matches = config.competitions.filter((competition) => competition.name === league);
    if (matches.length === 0) {
      throw new PlayerScopeError("The requested league or season is not in the player ingestion config.");
    }
    if (matches.length > 1) {
      throw new PlayerScopeError(`The league name ${league} matches more than one configured competition. No provider request was sent.`);
    }
    const match = matches[0];
    if (match) {
      selected.push(match);
    }
  }
  return selected;
}

function seasonsNamed(config: PlayerIngestionConfig, seasons: string[]): string[] {
  const selected: string[] = [];
  for (const season of seasons) {
    if (!config.seasons.includes(season)) {
      throw new PlayerScopeError("The requested league or season is not in the player ingestion config.");
    }
    selected.push(season);
  }
  return selected;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}
