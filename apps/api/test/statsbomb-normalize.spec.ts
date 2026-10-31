import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { normalizeStatsBomb } from "../src/ingestion/statsbomb/normalize.js";

describe("StatsBomb open-data normalization", () => {
  it("reads the structural sample without creating empty statistics", () => {
    const sample = JSON.parse(
      readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/statsbomb-sample.json"),
        "utf8",
      ),
    ) as { competitions: unknown[]; matches: unknown[] };
    const [dataset] = normalizeStatsBomb({
      competitions: sample.competitions,
      matches: sample.matches,
      fetchedAt: "2026-10-31T00:00:00.000Z",
    });
    expect(dataset?.competition.name).toBe("Sample League");
    expect(dataset?.competition.type).toBe("LEAGUE");
    expect(dataset?.season.externalId).toBe("9001:1");
    expect(dataset?.matches).toHaveLength(1);
    expect(dataset?.matches[0]?.kickoffPrecision).toBe("CLOCK_WITHOUT_ZONE");
    expect(dataset?.matches[0]?.kickoffTime).toBe("2018-08-11T15:00:00.000Z");
    expect(dataset?.matches[0]?.statistics).toEqual([]);
    expect(dataset?.matches[0]?.raw.sourceUpdatedAt).toBe("2024-01-01T00:00:00.000Z");
    expect(dataset?.teams).toHaveLength(2);
  });
});
