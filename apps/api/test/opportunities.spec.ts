import { describe, expect, it } from "vitest";
import { buildUpcomingOpportunities } from "../src/predictions/opportunities.js";

describe("upcoming prediction opportunities", () => {
  it("reports the manual window and does not schedule a run", () => {
    const now = new Date("2026-11-03T12:00:00.000Z");
    const soon = new Date("2026-11-04T18:00:00.000Z");
    const later = new Date("2026-11-10T18:00:00.000Z");
    const report = buildUpcomingOpportunities({
      now,
      fixtures: [
        {
          matchId: "soon",
          competition: "Ligue 1",
          homeTeam: "Home",
          awayTeam: "Away",
          kickoff: soon,
          kickoffPrecision: "INSTANT",
          status: "SCHEDULED",
          targetLeague: true,
          predictions: [
            {
              policyName: "manual-daily-v1",
              timing: "ON_TIME",
              recordStatus: "ACTIVE",
              scheduledKickoffTime: new Date("2026-11-03T18:00:00.000Z"),
              modelName: "xgboost_c",
              modelVersion: "1.0.0",
            },
          ],
        },
        {
          matchId: "later",
          competition: "Serie A",
          homeTeam: "A",
          awayTeam: "B",
          kickoff: later,
          kickoffPrecision: "INSTANT",
          status: "SCHEDULED",
          targetLeague: true,
          predictions: [],
        },
        {
          matchId: "finished",
          competition: "Premier League",
          homeTeam: "Old",
          awayTeam: "Side",
          kickoff: new Date("2026-11-01T15:00:00.000Z"),
          kickoffPrecision: "INSTANT",
          status: "FINISHED",
          targetLeague: true,
          predictions: [],
        },
      ],
    });
    expect(report.fixtures).toHaveLength(2);
    expect(report.fixtures[0]?.rescheduled).toBe(true);
    expect(report.fixtures[0]?.predictionExists).toBe(false);
    expect(report.fixtures[0]?.eligibility).toBe("eligible");
    expect(report.currentlyEligible).toBe(1);
    expect(report.recommendation).toContain("pnpm daily");
    expect(report.recommendation).toContain("not an automatic schedule");
  });
});
