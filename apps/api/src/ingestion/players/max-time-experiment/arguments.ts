import { parseArgs } from "node:util";
import { maxTimeSeconds } from "./format.js";
import { PREMIER_LEAGUE_2022_SCOPE } from "./scope.js";

export interface MaxTimeArguments {
  execute: boolean;
  completePages: boolean;
  budget?: number;
  seasonName: string | null;
  cutoffA: string | null;
  cutoffB: string | null;
  authorizeHistorical: boolean;
}

export function parseMaxTimeArguments(argv: string[]): MaxTimeArguments {
  const args = [...argv];
  while (args[0] === "--") {
    args.shift();
  }
  const { values } = parseArgs({
    args,
    options: {
      execute: { type: "boolean", default: false },
      "complete-pages": { type: "boolean", default: false },
      budget: { type: "string" },
      season: { type: "string" },
      "cutoff-a": { type: "string" },
      "cutoff-b": { type: "string" },
      "authorize-historical": { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const seasonName = values.season ?? null;
  const cutoffA = values["cutoff-a"] ?? null;
  const cutoffB = values["cutoff-b"] ?? null;
  const authorizeHistorical = values["authorize-historical"] === true;
  const completePages = values["complete-pages"] === true;
  const execute = values.execute === true;
  let budget: number | undefined;
  if (values.budget !== undefined) {
    if (!/^\d+$/.test(values.budget)) {
      throw new Error("--budget must be a non-negative integer. No provider request was sent.");
    }
    budget = Number(values.budget);
  }
  if (seasonName !== null && seasonName !== "2026/2027" && seasonName !== PREMIER_LEAGUE_2022_SCOPE.seasonName) {
    throw new Error("Only Premier League 2026/2027 and 2022/2023 are configured. No provider request was sent.");
  }
  const historical = seasonName === PREMIER_LEAGUE_2022_SCOPE.seasonName;
  if (!historical) {
    if (authorizeHistorical || cutoffA !== null || cutoffB !== null) {
      throw new Error("Premier League 2026/2027 keeps its stored cutoffs and directory. No provider request was sent.");
    }
    if (budget !== undefined && !completePages) {
      throw new Error("--budget is only accepted with --complete-pages. No provider request was sent.");
    }
    if (execute && completePages && budget === undefined) {
      throw new Error("--complete-pages requires --budget. No provider request was sent.");
    }
    return { execute, completePages, budget, seasonName, cutoffA: null, cutoffB: null, authorizeHistorical: false };
  }
  if ((cutoffA === null) !== (cutoffB === null)) {
    throw new Error("Historical cutoffs must be supplied together. No provider request was sent.");
  }
  if (cutoffA !== null && cutoffB !== null) {
    const left = maxTimeSeconds(cutoffA);
    const right = maxTimeSeconds(cutoffB);
    if (left >= right) {
      throw new Error("The first historical cutoff must be strictly before the second. No provider request was sent.");
    }
  }
  if (budget !== undefined && !completePages && !(execute && authorizeHistorical)) {
    throw new Error("--budget is only accepted with --complete-pages or with --execute --authorize-historical. No provider request was sent.");
  }
  if (authorizeHistorical && !execute) {
    throw new Error("--authorize-historical is only accepted with --execute. No provider request was sent.");
  }
  if (execute && !authorizeHistorical) {
    throw new Error("Historical execution requires --authorize-historical and --budget. No provider request was sent.");
  }
  if (execute && budget === undefined) {
    throw new Error("Historical execution requires --budget. No provider request was sent.");
  }
  if (execute && completePages && budget === undefined) {
    throw new Error("--complete-pages requires --budget. No provider request was sent.");
  }
  return {
    execute,
    completePages,
    budget,
    seasonName,
    cutoffA: cutoffA ?? PREMIER_LEAGUE_2022_SCOPE.cutoffA,
    cutoffB: cutoffB ?? PREMIER_LEAGUE_2022_SCOPE.cutoffB,
    authorizeHistorical,
  };
}
