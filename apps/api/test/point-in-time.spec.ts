import { describe, expect, it } from "vitest";
import {
  kickoffIsVerifiedInstant,
  oddsUsableBeforeCutoff,
  snapshotUsableBeforeCutoff,
} from "../src/ingestion/point-in-time.js";

const cutoff = new Date("2018-08-10T15:00:00.000Z");

describe("point-in-time eligibility", () => {
  it("accepts only a published snapshot whose publication and state are both before the cutoff", () => {
    expect(
      snapshotUsableBeforeCutoff({
        asOf: new Date("2018-08-10T12:00:00.000Z"),
        publishedAt: null,
        availability: "UNKNOWN",
        cutoff,
      }),
    ).toBe(false);
    expect(
      snapshotUsableBeforeCutoff({
        asOf: new Date("2018-08-01T00:00:00.000Z"),
        publishedAt: new Date("2018-08-01T00:00:00.000Z"),
        availability: "RECONSTRUCTED",
        cutoff,
      }),
    ).toBe(false);
    expect(
      snapshotUsableBeforeCutoff({
        asOf: new Date("2018-08-10T12:00:00.000Z"),
        publishedAt: new Date("2018-08-10T12:00:00.000Z"),
        availability: "PUBLISHED",
        cutoff,
      }),
    ).toBe(true);
    expect(
      snapshotUsableBeforeCutoff({
        asOf: cutoff,
        publishedAt: new Date("2018-08-10T12:00:00.000Z"),
        availability: "PUBLISHED",
        cutoff,
      }),
    ).toBe(false);
  });

  it("requires a source-supplied odds capture time before the cutoff", () => {
    expect(
      oddsUsableBeforeCutoff({
        timingKnown: false,
        capturedAt: new Date("2018-08-10T12:00:00.000Z"),
        cutoff,
      }),
    ).toBe(false);
    expect(
      oddsUsableBeforeCutoff({
        timingKnown: true,
        capturedAt: cutoff,
        cutoff,
      }),
    ).toBe(false);
    expect(kickoffIsVerifiedInstant("DATE_ONLY")).toBe(false);
    expect(kickoffIsVerifiedInstant("CLOCK_WITHOUT_ZONE")).toBe(false);
  });
});
