import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { classifyCheckpointRefresh, classifyFixtureChanges } from "../src/ingestion/current/refresh.js";
import { shouldSkipCompletedCheckpoint } from "../src/ingestion/historical/engine.js";
import {
  MANUAL_DAILY_MAX_LEAD_HOURS,
  MANUAL_DAILY_MIN_LEAD_HOURS,
  MANUAL_DAILY_POLICY,
  classifyManualDailyOpportunity,
  classifyOpportunity,
  outcomeLabel,
  scorePrediction,
} from "../src/predictions/opportunities.js";

describe("current-season refresh boundaries", () => {
  it("does not let a completed historical checkpoint suppress the ongoing season", () => {
    const historical = classifyCheckpointRefresh({
      seasonName: "2018/2019",
      ongoingSeason: "2026/2027",
      checkpointStatus: "COMPLETED",
      refreshCompleted: false,
    });
    const ongoing = classifyCheckpointRefresh({
      seasonName: "2026/2027",
      ongoingSeason: "2026/2027",
      checkpointStatus: "COMPLETED",
      refreshCompleted: true,
    });
    expect(historical.action).toBe("SKIP");
    expect(ongoing.action).toBe("FETCH");
    expect(shouldSkipCompletedCheckpoint("COMPLETED", false)).toBe(true);
    expect(shouldSkipCompletedCheckpoint("COMPLETED", true)).toBe(false);
    expect(shouldSkipCompletedCheckpoint("PARTIAL", false)).toBe(false);
    expect(shouldSkipCompletedCheckpoint("FAILED", false)).toBe(false);
  });

  it("keeps a kickoff change on the same fixture identity", () => {
    const changes = classifyFixtureChanges([
      { status: "SCHEDULED", eventTime: "2026-11-02T17:30:00.000Z" },
      { status: "POSTPONED", eventTime: "2026-11-04T19:00:00.000Z" },
      { status: "CANCELLED", eventTime: "2026-11-04T19:00:00.000Z" },
    ]);
    expect(changes.rescheduled).toBe(true);
    expect(changes.postponed).toBe(true);
    expect(changes.cancelled).toBe(true);
  });

  it("records a closed window as missed and keeps home/draw/away order", () => {
    const kickoff = new Date("2026-11-02T17:30:00.000Z");
    const missed = classifyOpportunity({
      kickoff,
      now: new Date("2026-11-01T21:30:00.000Z"),
      firstObservedAt: new Date("2026-11-01T12:00:00.000Z"),
      status: "SCHEDULED",
      predictions: [],
    });
    expect(missed).toBe("MISSED");
    expect(outcomeLabel(2, 4)).toBe("A");
    expect(outcomeLabel(2, 1)).toBe("H");
    const scored = scorePrediction([0.64106823, 0.22895913, 0.12997264], "A");
    expect(scored.argmax).toBe("H");
    expect(scored.correct).toBe(false);
  });

  it("keeps the manual daily horizon separate from the 24-hour window", () => {
    const config = JSON.parse(readFileSync(new URL("../../../config/prospective.json", import.meta.url), "utf8")) as {
      manual_daily: { policy_name: string; min_lead_hours: number; max_lead_hours: number };
    };
    expect(config.manual_daily.policy_name).toBe(MANUAL_DAILY_POLICY);
    expect(config.manual_daily.min_lead_hours).toBe(MANUAL_DAILY_MIN_LEAD_HOURS);
    expect(config.manual_daily.max_lead_hours).toBe(MANUAL_DAILY_MAX_LEAD_HOURS);
    const kickoff = new Date("2026-11-04T18:00:00.000Z");
    const eligible = classifyManualDailyOpportunity({
      kickoff,
      now: new Date("2026-11-03T18:00:00.000Z"),
      firstObservedAt: new Date("2026-11-01T12:00:00.000Z"),
      status: "SCHEDULED",
      predictions: [],
    });
    const tooSoon = classifyManualDailyOpportunity({
      kickoff,
      now: new Date("2026-11-04T14:00:00.000Z"),
      firstObservedAt: new Date("2026-11-01T12:00:00.000Z"),
      status: "SCHEDULED",
      predictions: [],
    });
    const postponed = classifyManualDailyOpportunity({
      kickoff,
      now: new Date("2026-11-03T18:00:00.000Z"),
      firstObservedAt: new Date("2026-11-01T12:00:00.000Z"),
      status: "POSTPONED",
      predictions: [],
    });
    expect(eligible).toBe("ELIGIBLE");
    expect(tooSoon).toBe("INSIDE_MINIMUM_LEAD");
    expect(postponed).toBe("EXCLUDED");
    const leadWindow = classifyOpportunity({
      kickoff,
      now: new Date("2026-11-03T12:00:00.000Z"),
      firstObservedAt: new Date("2026-11-01T12:00:00.000Z"),
      status: "SCHEDULED",
      predictions: [],
    });
    expect(leadWindow).toBe("NOT_YET_ELIGIBLE");
  });
});
