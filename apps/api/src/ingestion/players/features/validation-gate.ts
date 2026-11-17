export interface ValidationGate {
  pilot: {
    competition: "Premier League";
    season: "2022/2023";
    selectedPlayers: number | null;
    verifiedReferenceValues: number;
    limitation: string;
  };
  minimumEvidenceBeforeRetrospectiveTraining: string[];
  manualWorkflow: {
    appearances: string;
    minutes: string;
    goals: string;
    assists: string;
  };
  trainingAuthorizedByThisGate: false;
}

export function buildValidationGate(input: { selectedPlayers: number | null; verifiedReferenceValues: number }): ValidationGate {
  const verified = input.verifiedReferenceValues;
  return {
    pilot: {
      competition: "Premier League",
      season: "2022/2023",
      selectedPlayers: input.selectedPlayers,
      verifiedReferenceValues: verified,
      limitation:
        verified === 0
          ? "The independent validation pilot can list players and still has no verified reference values. Selecting those players is not evidence that their appearances, minutes, goals, or assists are correct."
          : `${verified} reference cells are present and have not been treated as a passed validation by this phase.`,
    },
    minimumEvidenceBeforeRetrospectiveTraining: [
      "A pre-registered sample, including the existing 18-player pilot, has an independent reference for appearances, minutes, goals, and assists at the snapshot cutoff.",
      "Each reference names a source that is not the FootyStats payload being checked, and names the date that source was consulted.",
      "Disagreements stay visible. The reconstructed totals are not edited to match the reference.",
      "Every player who would enter a squad feature has a dated club membership that covers the prediction cutoff. An observed club id is not that membership.",
      "A provider publication time strictly before the prediction cutoff is still required for a strict feature. This validation does not create publishedAt.",
      "A separate written authorization is required before any retrospective training experiment. This gate does not grant it.",
    ],
    manualWorkflow: {
      appearances: "For each pilot player, copy the reconstructed appearance total and the cutoff into a review sheet. Find an independent appearance log for that player and season up to the cutoff. Record the source, the date, and the independent total. Leave the cell blank when the source does not say. Do not convert a blank into zero.",
      minutes: "Repeat that comparison for minutes. Confirm whether the independent source counts stoppage time the same way. A definition difference is recorded and is not resolved by scaling the FootyStats total.",
      goals: "Repeat that comparison for goals. Own goals and penalty goals need the independent source's definition written next to the number.",
      assists: "Repeat that comparison for assists. Assist definitions differ by source, so a mismatch is a definition note until both sides use the same event list.",
    },
    trainingAuthorizedByThisGate: false,
  };
}
