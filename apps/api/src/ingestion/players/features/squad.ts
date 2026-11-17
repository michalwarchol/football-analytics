import { SQUAD_FEATURE_IDS, type SquadFeatureId } from "./constants.js";

export interface SquadPlayerInput {
  providerPlayerId: string;
  goals: number | null;
  minutesPlayed: number | null;
  goalsInvalid: boolean;
  minutesInvalid: boolean;
}

export interface SquadMath {
  values: Record<SquadFeatureId, number | null>;
  reasons: Record<SquadFeatureId, string | null>;
  playersIncluded: number;
  top3PlayersIncluded: number | null;
}

const EMPTY_VALUES = (): Record<SquadFeatureId, number | null> => ({
  squad_goal_concentration: null,
  squad_minutes_concentration: null,
  top_scorer_goal_share: null,
  top3_scorers_goal_share: null,
  squad_depth: null,
  squad_active_players: null,
});

/**
 * Herfindahl index and the other five squad statistics.
 * A missing or negative input stays null. A zero denominator stays null. A genuine zero count stays zero.
 */
export function computeSquadMath(players: readonly SquadPlayerInput[], depthMinutes: number): SquadMath {
  const values = EMPTY_VALUES();
  const reasons = EMPTY_VALUES() as Record<SquadFeatureId, string | null>;
  if (!Number.isFinite(depthMinutes) || depthMinutes < 0) {
    fill(reasons, "INVALID_DEPTH_THRESHOLD");
    return { values, reasons, playersIncluded: players.length, top3PlayersIncluded: null };
  }
  if (players.length === 0) {
    fill(reasons, "EMPTY_SQUAD");
    return { values, reasons, playersIncluded: 0, top3PlayersIncluded: null };
  }
  const identities = new Set<string>();
  for (const player of players) {
    if (!player.providerPlayerId || identities.has(player.providerPlayerId)) {
      fill(reasons, "INVALID_PLAYER_IDENTITY");
      return { values, reasons, playersIncluded: players.length, top3PlayersIncluded: null };
    }
    identities.add(player.providerPlayerId);
  }

  const goals = goalColumn(players);
  if (typeof goals === "string") {
    values.squad_goal_concentration = null;
    values.top_scorer_goal_share = null;
    values.top3_scorers_goal_share = null;
    reasons.squad_goal_concentration = goals;
    reasons.top_scorer_goal_share = goals;
    reasons.top3_scorers_goal_share = goals;
  } else {
    const total = goals.reduce((sum, value) => sum + value, 0);
    if (total === 0) {
      reasons.squad_goal_concentration = "ZERO_DENOMINATOR";
      reasons.top_scorer_goal_share = "ZERO_DENOMINATOR";
      reasons.top3_scorers_goal_share = "ZERO_DENOMINATOR";
    } else {
      values.squad_goal_concentration = goals.reduce((sum, value) => sum + (value / total) ** 2, 0);
      values.top_scorer_goal_share = Math.max(...goals) / total;
      const ranked = players
        .map((player) => ({ id: player.providerPlayerId, goals: player.goals ?? 0 }))
        .sort((left, right) => right.goals - left.goals || comparePlayerId(left.id, right.id));
      const top3 = ranked.slice(0, 3);
      values.top3_scorers_goal_share = top3.reduce((sum, player) => sum + player.goals, 0) / total;
      reasons.top3_scorers_goal_share = null;
    }
  }

  const minutes = minuteColumn(players);
  if (typeof minutes === "string") {
    reasons.squad_minutes_concentration = minutes;
    reasons.squad_depth = minutes;
    reasons.squad_active_players = minutes;
  } else {
    const total = minutes.reduce((sum, value) => sum + value, 0);
    if (total === 0) {
      reasons.squad_minutes_concentration = "ZERO_DENOMINATOR";
    } else {
      values.squad_minutes_concentration = minutes.reduce((sum, value) => sum + (value / total) ** 2, 0);
    }
    values.squad_depth = minutes.filter((value) => value >= depthMinutes).length;
    values.squad_active_players = minutes.filter((value) => value > 0).length;
  }

  for (const feature of SQUAD_FEATURE_IDS) {
    if (values[feature] !== null) {
      reasons[feature] = null;
    }
  }
  const top3PlayersIncluded =
    values.top3_scorers_goal_share === null ? null : Math.min(3, players.filter((player) => player.goals !== null).length);
  return { values, reasons, playersIncluded: players.length, top3PlayersIncluded };
}

/**
 * Share of squad players at or above half of a full appearance in every completed fixture so far.
 * This is not a feature column. A fixed 450-minute count means something different in August than in May.
 */
export function normalizedDepthShare(players: readonly SquadPlayerInput[], elapsedCompletedFixtures: number): number | null {
  if (!Number.isInteger(elapsedCompletedFixtures) || elapsedCompletedFixtures <= 0) {
    return null;
  }
  const threshold = elapsedCompletedFixtures * 90 * 0.5;
  let active = 0;
  let deep = 0;
  for (const player of players) {
    if (player.minutesInvalid || player.minutesPlayed === null || player.minutesPlayed < 0) {
      return null;
    }
    if (player.minutesPlayed > 0) {
      active += 1;
      if (player.minutesPlayed >= threshold) {
        deep += 1;
      }
    }
  }
  if (active === 0) {
    return null;
  }
  return deep / active;
}

/** Numeric order for integer provider ids. Other ids use lexicographic order. */
export function comparePlayerId(left: string, right: string): number {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const a = BigInt(left);
    const b = BigInt(right);
    if (a < b) {
      return -1;
    }
    if (a > b) {
      return 1;
    }
    return 0;
  }
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function goalColumn(players: readonly SquadPlayerInput[]): number[] | string {
  const values: number[] = [];
  for (const player of players) {
    if (player.goalsInvalid) {
      return "NEGATIVE_STATISTIC";
    }
    if (player.goals === null) {
      return "MISSING_STATISTIC";
    }
    if (player.goals < 0) {
      return "NEGATIVE_STATISTIC";
    }
    values.push(player.goals);
  }
  return values;
}

function minuteColumn(players: readonly SquadPlayerInput[]): number[] | string {
  const values: number[] = [];
  for (const player of players) {
    if (player.minutesInvalid) {
      return "NEGATIVE_STATISTIC";
    }
    if (player.minutesPlayed === null) {
      return "MISSING_STATISTIC";
    }
    if (player.minutesPlayed < 0) {
      return "NEGATIVE_STATISTIC";
    }
    values.push(player.minutesPlayed);
  }
  return values;
}

function fill(reasons: Record<SquadFeatureId, string | null>, reason: string): void {
  for (const feature of SQUAD_FEATURE_IDS) {
    reasons[feature] = reason;
  }
}
