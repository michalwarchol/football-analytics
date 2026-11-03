export const MANUAL_DAILY_POLICY = "manual-daily-v1";
export const MANUAL_DAILY_MIN_LEAD_HOURS = 6;
export const MANUAL_DAILY_MAX_LEAD_HOURS = 48;

export type ManualDailyState =
  | "COVERED"
  | "ELIGIBLE"
  | "INSIDE_MINIMUM_LEAD"
  | "BEYOND_HORIZON"
  | "MISSED"
  | "DISCOVERED_LATE"
  | "EXCLUDED";

export type OpportunityState =
  | "COVERED"
  | "NOT_YET_ELIGIBLE"
  | "WINDOW_OPEN"
  | "MISSED"
  | "DISCOVERED_LATE"
  | "EXCLUDED";

export function classifyOpportunity(input: {
  kickoff: Date;
  now: Date;
  firstObservedAt: Date | null;
  status: string;
  predictions: Array<{ policyName: string; timing: string; scheduledKickoffTime: Date }>;
  leadHours?: number;
  earlyWindowHours?: number;
  policyName?: string;
}): OpportunityState {
  if (input.status === "CANCELLED" || input.status === "ABANDONED" || input.status === "POSTPONED") {
    return "EXCLUDED";
  }
  const leadHours = input.leadHours ?? 24;
  const earlyWindowHours = input.earlyWindowHours ?? 3;
  const policyName = input.policyName ?? "lead-24h";
  const windowEnd = input.kickoff.getTime() - leadHours * 60 * 60 * 1000;
  const windowStart = windowEnd - earlyWindowHours * 60 * 60 * 1000;
  const covered = input.predictions.some(
    (row) =>
      row.policyName === policyName &&
      row.timing === "ON_TIME" &&
      row.scheduledKickoffTime.getTime() === input.kickoff.getTime(),
  );
  if (covered) return "COVERED";
  const now = input.now.getTime();
  if (now < windowStart) return "NOT_YET_ELIGIBLE";
  if (now <= windowEnd) return "WINDOW_OPEN";
  if (input.firstObservedAt === null || input.firstObservedAt.getTime() > windowEnd) return "DISCOVERED_LATE";
  return "MISSED";
}

export function classifyManualDailyOpportunity(input: {
  kickoff: Date;
  now: Date;
  firstObservedAt: Date | null;
  status: string;
  predictions: Array<{ policyName: string; timing: string; scheduledKickoffTime: Date }>;
  minLeadHours?: number;
  maxLeadHours?: number;
  policyName?: string;
}): ManualDailyState {
  if (input.status === "CANCELLED" || input.status === "ABANDONED" || input.status === "POSTPONED") {
    return "EXCLUDED";
  }
  const minLeadHours = input.minLeadHours ?? MANUAL_DAILY_MIN_LEAD_HOURS;
  const maxLeadHours = input.maxLeadHours ?? MANUAL_DAILY_MAX_LEAD_HOURS;
  const policyName = input.policyName ?? MANUAL_DAILY_POLICY;
  const windowEnd = input.kickoff.getTime() - minLeadHours * 60 * 60 * 1000;
  const windowStart = input.kickoff.getTime() - maxLeadHours * 60 * 60 * 1000;
  const covered = input.predictions.some(
    (row) =>
      row.policyName === policyName &&
      row.timing === "ON_TIME" &&
      row.scheduledKickoffTime.getTime() === input.kickoff.getTime(),
  );
  if (covered) return "COVERED";
  const now = input.now.getTime();
  if (now < windowStart) return "BEYOND_HORIZON";
  if (now <= windowEnd) return "ELIGIBLE";
  if (now < input.kickoff.getTime()) return "INSIDE_MINIMUM_LEAD";
  if (input.firstObservedAt === null || input.firstObservedAt.getTime() > windowEnd) return "DISCOVERED_LATE";
  return "MISSED";
}

export function outcomeLabel(homeGoals: number, awayGoals: number): "H" | "D" | "A" {
  if (homeGoals > awayGoals) return "H";
  if (homeGoals < awayGoals) return "A";
  return "D";
}

export function scorePrediction(probabilities: [number, number, number], label: "H" | "D" | "A"): {
  logLoss: number;
  brierScore: number;
  argmax: "H" | "D" | "A";
  correct: boolean;
} {
  const labels = ["H", "D", "A"] as const;
  const index = labels.indexOf(label);
  const argmaxIndex = probabilities[0] >= probabilities[1] && probabilities[0] >= probabilities[2] ? 0 : probabilities[1] >= probabilities[2] ? 1 : 2;
  const probability = Math.min(1, Math.max(probabilities[index] ?? 0, 1e-15));
  const brier = probabilities.reduce((sum, value, position) => sum + (value - (position === index ? 1 : 0)) ** 2, 0);
  return {
    logLoss: -Math.log(probability),
    brierScore: brier,
    argmax: labels[argmaxIndex] ?? "H",
    correct: labels[argmaxIndex] === label,
  };
}
