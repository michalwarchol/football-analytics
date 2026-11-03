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

const WARSAW = "Europe/Warsaw";

export interface OpportunityFixtureInput {
  matchId: string;
  competition: string;
  homeTeam: string;
  awayTeam: string;
  kickoff: Date;
  kickoffPrecision: string;
  status: string;
  targetLeague: boolean;
  predictions: Array<{
    policyName: string;
    timing: string;
    recordStatus?: string;
    scheduledKickoffTime: Date;
    modelName?: string;
    modelVersion?: string;
  }>;
}

export interface OpportunityRow {
  matchId: string;
  competition: string;
  homeTeam: string;
  awayTeam: string;
  kickoffTime: string;
  kickoffTimeWarsaw: string;
  status: string;
  hoursUntilKickoff: number;
  eligibility: "eligible" | "too_early" | "too_close_to_kickoff" | "invalid_fixture_status";
  eligibilityReason: string;
  eligibleFrom: string;
  eligibleUntil: string;
  eligibleFromWarsaw: string;
  eligibleUntilWarsaw: string;
  predictionExists: boolean;
  existingPolicy: string | null;
  existingModelVersions: string[];
  rescheduled: boolean;
}

export function buildUpcomingOpportunities(input: {
  fixtures: OpportunityFixtureInput[];
  now: Date;
  minLeadHours?: number;
  maxLeadHours?: number;
  policyName?: string;
  limit?: number;
}): { fixtures: OpportunityRow[]; currentlyEligible: number; recommendation: string } {
  const minLeadHours = input.minLeadHours ?? MANUAL_DAILY_MIN_LEAD_HOURS;
  const maxLeadHours = input.maxLeadHours ?? MANUAL_DAILY_MAX_LEAD_HOURS;
  const policyName = input.policyName ?? MANUAL_DAILY_POLICY;
  const rows: OpportunityRow[] = [];
  for (const fixture of input.fixtures) {
    if (!fixture.targetLeague || fixture.kickoffPrecision !== "INSTANT") continue;
    if (fixture.status === "FINISHED" || fixture.status === "CANCELLED" || fixture.status === "ABANDONED") continue;
    if (fixture.status !== "SCHEDULED" || fixture.kickoff.getTime() <= input.now.getTime()) continue;
    const eligibleFrom = new Date(fixture.kickoff.getTime() - maxLeadHours * 60 * 60 * 1000);
    const eligibleUntil = new Date(fixture.kickoff.getTime() - minLeadHours * 60 * 60 * 1000);
    const sameKickoff = fixture.predictions.filter(
      (row) =>
        row.policyName === policyName &&
        row.timing === "ON_TIME" &&
        (row.recordStatus ?? "ACTIVE") === "ACTIVE" &&
        row.scheduledKickoffTime.getTime() === fixture.kickoff.getTime(),
    );
    const otherKickoff = fixture.predictions.some(
      (row) =>
        row.policyName === policyName &&
        (row.recordStatus ?? "ACTIVE") === "ACTIVE" &&
        row.scheduledKickoffTime.getTime() !== fixture.kickoff.getTime(),
    );
    let eligibility: OpportunityRow["eligibility"] = "eligible";
    let eligibilityReason = "within_horizon";
    if (input.now < eligibleFrom) {
      eligibility = "too_early";
      eligibilityReason = "beyond_horizon";
    } else if (input.now > eligibleUntil) {
      eligibility = "too_close_to_kickoff";
      eligibilityReason = "inside_minimum_lead";
    }
    if (sameKickoff.length > 0 && eligibility === "eligible") eligibilityReason = "already_predicted";
    rows.push({
      matchId: fixture.matchId,
      competition: fixture.competition,
      homeTeam: fixture.homeTeam,
      awayTeam: fixture.awayTeam,
      kickoffTime: fixture.kickoff.toISOString(),
      kickoffTimeWarsaw: warsawStamp(fixture.kickoff),
      status: fixture.status,
      hoursUntilKickoff: (fixture.kickoff.getTime() - input.now.getTime()) / 3600000,
      eligibility,
      eligibilityReason,
      eligibleFrom: eligibleFrom.toISOString(),
      eligibleUntil: eligibleUntil.toISOString(),
      eligibleFromWarsaw: warsawStamp(eligibleFrom),
      eligibleUntilWarsaw: warsawStamp(eligibleUntil),
      predictionExists: sameKickoff.length > 0,
      existingPolicy: sameKickoff[0]?.policyName ?? null,
      existingModelVersions: [...new Set(sameKickoff.map((row) => `${row.modelName ?? "model"} ${row.modelVersion ?? ""}`.trim()))].sort(),
      rescheduled: otherKickoff,
    });
  }
  rows.sort((left, right) => left.kickoffTime.localeCompare(right.kickoffTime) || left.matchId.localeCompare(right.matchId));
  const currentlyEligible = rows.filter((row) => row.eligibility === "eligible" && !row.predictionExists).length;
  const nextWindow = rows.find((row) => row.eligibility === "too_early" && !row.predictionExists);
  const recommendation =
    currentlyEligible > 0
      ? "Eligible fixtures exist now. Predictions can be generated by running pnpm daily. This is a recommendation, not an automatic schedule. One run does not cover fixtures whose windows open later."
      : nextWindow
        ? `No target fixture is inside the prediction window now. The earliest later window opens at ${nextWindow.eligibleFrom} UTC (${nextWindow.eligibleFromWarsaw} Europe/Warsaw). Run pnpm daily manually during an open window. This is not a scheduled job, and one run does not cover every later match.`
        : "No upcoming target-league fixture is waiting for a prediction. This is a recommendation, not a scheduled run.";
  return { fixtures: rows.slice(0, input.limit ?? 10), currentlyEligible, recommendation };
}

function warsawStamp(value: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: WARSAW,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(value);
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
