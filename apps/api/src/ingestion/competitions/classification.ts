import type { CompetitionCategory, CompetitionType } from "@football-analytics/shared";

export const COMPETITION_CATEGORIES = [
  "DOMESTIC_LEAGUE",
  "DOMESTIC_CUP",
  "DOMESTIC_LEAGUE_CUP",
  "EUROPEAN_CUP",
  "EUROPEAN_QUALIFICATION",
  "DOMESTIC_SUPER_CUP",
  "OTHER",
] as const satisfies readonly CompetitionCategory[];

export const CUP_SCORE_CATEGORIES = [
  "DOMESTIC_CUP",
  "DOMESTIC_LEAGUE_CUP",
  "EUROPEAN_CUP",
  "EUROPEAN_QUALIFICATION",
  "DOMESTIC_SUPER_CUP",
] as const satisfies readonly CompetitionCategory[];

export function isCompetitionCategory(value: string): value is CompetitionCategory {
  return (COMPETITION_CATEGORIES as readonly string[]).includes(value);
}

export function usesCupScoreRules(category: CompetitionCategory | null | undefined): boolean {
  return category !== null && category !== undefined && (CUP_SCORE_CATEGORIES as readonly string[]).includes(category);
}

export function providerTypeForCategory(category: CompetitionCategory): CompetitionType {
  if (category === "DOMESTIC_LEAGUE") {
    return "LEAGUE";
  }
  if (category === "OTHER") {
    return "OTHER";
  }
  return "CUP";
}
