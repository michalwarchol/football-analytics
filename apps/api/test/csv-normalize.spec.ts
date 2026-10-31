import { describe, expect, it } from "vitest";
import { normalizeMatchCsv } from "../src/ingestion/csv/normalize.js";

const csv = `Date,HomeTeam,AwayTeam,FTHG,FTAG
10/08/18,Arsenal,Chelsea,2,1
10/08/18,Arsenal,Chelsea,2,1
31/02/18,Everton,Liverpool,0,0
11/08/18,Spurs,,1,0
12/08/93,Leeds,Norwich,1,1
`;

describe("CSV match normalization", () => {
  it("imports valid rows, skips duplicates and invalid rows, and keeps two-digit years in the 1900s", () => {
    const dataset = normalizeMatchCsv({
      csvText: csv,
      mapping: {
        date: "Date",
        homeTeam: "HomeTeam",
        awayTeam: "AwayTeam",
        homeGoals: "FTHG",
        awayGoals: "FTAG",
      },
      competition: {
        externalId: "E0",
        name: "Premier League",
        country: "England",
        type: "LEAGUE",
      },
      season: { externalId: "E0-1819", name: "2018/2019" },
      dateOrder: "DMY",
      source: { identifier: "football-data-co-uk", name: "Football-Data.co.uk" },
      fetchedAt: "2026-10-31T00:00:00.000Z",
    });

    expect(dataset.matches).toHaveLength(2);
    expect(dataset.rejectedRecords).toBe(3);
    expect(dataset.matches[0]?.kickoffPrecision).toBe("DATE_ONLY");
    expect(dataset.matches[0]?.kickoffTime).toBe("2018-08-10T00:00:00.000Z");
    expect(dataset.matches[0]?.homeGoals).toBe(2);
    expect(dataset.matches[1]?.kickoffTime.startsWith("1993-08-12")).toBe(true);
    expect(dataset.issues.map((issue) => issue.code)).toEqual([
      "duplicate_match",
      "invalid_kickoff",
      "missing_team",
    ]);
    expect(dataset.matches[0]?.statistics).toEqual([]);
  });

  it("keeps one match when the same teams are listed on a later date", () => {
    const dataset = normalizeMatchCsv({
      csvText: `Date,HomeTeam,AwayTeam,FTHG,FTAG
10/08/18,Arsenal,Chelsea,2,1
18/08/18,Arsenal,Chelsea,0,0
`,
      mapping: {
        date: "Date",
        homeTeam: "HomeTeam",
        awayTeam: "AwayTeam",
        homeGoals: "FTHG",
        awayGoals: "FTAG",
      },
      competition: {
        externalId: "E0",
        name: "Premier League",
        country: "England",
        type: "LEAGUE",
      },
      season: { externalId: "E0-1819", name: "2018/2019" },
      dateOrder: "DMY",
      source: { identifier: "football-data-co-uk", name: "Football-Data.co.uk" },
      fetchedAt: "2026-10-31T00:00:00.000Z",
    });
    expect(dataset.matches).toHaveLength(1);
    expect(dataset.matches[0]?.kickoffTime).toBe("2018-08-10T00:00:00.000Z");
    expect(dataset.issues.map((issue) => issue.code)).toEqual(["duplicate_match"]);
  });
});
