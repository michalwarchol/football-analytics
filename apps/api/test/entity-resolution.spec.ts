import { describe, expect, it } from "vitest";
import { selectLinkCandidates, type TeamCandidate } from "../src/ingestion/entity-resolution.js";

const arsenal: TeamCandidate = {
  teamId: "arsenal",
  name: "Arsenal",
  country: "England",
  category: "SENIOR",
  playedInCompetition: true,
};

describe("team candidate selection", () => {
  it("does not treat a similar name as the same team", () => {
    const result = selectLinkCandidates(
      { name: "Arsenal FC", country: "England", category: "SENIOR", competitionId: null },
      [arsenal],
    );
    expect(result).toEqual({ status: "none", candidates: [] });
  });

  it("suggests one exact match and leaves the link decision to the caller", () => {
    const result = selectLinkCandidates(
      { name: " arsenal ", country: null, category: null, competitionId: null },
      [arsenal],
    );
    expect(result.status).toBe("suggestion");
    expect(result.candidates.map((candidate) => candidate.teamId)).toEqual(["arsenal"]);
  });

  it("excludes a different country or category and reports several exact matches as ambiguous", () => {
    const women: TeamCandidate = { ...arsenal, teamId: "arsenal-w", category: "WOMEN", playedInCompetition: false };
    const spain: TeamCandidate = { ...arsenal, teamId: "arsenal-es", country: "Spain", playedInCompetition: false };
    const second: TeamCandidate = { ...arsenal, teamId: "arsenal-2", playedInCompetition: false };
    expect(
      selectLinkCandidates(
        { name: "Arsenal", country: "England", category: "SENIOR", competitionId: null },
        [arsenal, women, spain],
      ).candidates.map((candidate) => candidate.teamId),
    ).toEqual(["arsenal"]);
    const ambiguous = selectLinkCandidates(
      { name: "Arsenal", country: "England", category: "SENIOR", competitionId: null },
      [second, arsenal],
    );
    expect(ambiguous.status).toBe("ambiguous");
    expect(ambiguous.candidates.map((candidate) => candidate.teamId)).toEqual(["arsenal", "arsenal-2"]);
  });
});
