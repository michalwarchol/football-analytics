import type { FieldCompletenessCutoff, FieldStat, ResearchPlayerRecord, ResearchStatisticField } from "./schema.js";
import type { AssembledSnapshot } from "./project.js";

export function fieldCompleteness(snapshot: AssembledSnapshot, competition: {
  competitionKey: string;
  competitionName: string;
  seasonName: string;
  providerSeasonId: string;
}, decreasePlayerIds: ReadonlySet<string> = new Set()): FieldCompletenessCutoff {
  const records = snapshot.parsedRecords;
  const anomalyIds = new Set<string>();
  let anomalyEvents = 0;
  for (const record of records) {
    const events = chronologicalEvents(record, snapshot.requestedCutoff);
    if (events > 0 || decreasePlayerIds.has(record.providerPlayerId)) {
      anomalyIds.add(record.providerPlayerId);
      anomalyEvents += events + (decreasePlayerIds.has(record.providerPlayerId) ? 1 : 0);
    }
  }
  return {
    competitionKey: competition.competitionKey,
    competitionName: competition.competitionName,
    seasonName: competition.seasonName,
    providerSeasonId: competition.providerSeasonId,
    label: snapshot.label,
    requestedCutoff: snapshot.requestedCutoff,
    coverage: snapshot.coverage,
    populationClaim: snapshot.populationClaim,
    includedInResearchDataset: snapshot.includedInResearchDataset,
    players: records.length,
    validPlayerIds: records.filter((record) => record.providerPlayerId.length > 0).length,
    duplicatePlayerIds: snapshot.duplicatePlayerIds,
    missingPlayerIds: snapshot.missingPlayerIds,
    fields: {
      appearances: numericStat(records, "appearances"),
      minutesPlayed: numericStat(records, "minutesPlayed"),
      minutesHome: numericStat(records, "minutesHome"),
      minutesAway: numericStat(records, "minutesAway"),
      goals: numericStat(records, "goals"),
      assists: numericStat(records, "assists"),
      yellowCards: numericStat(records, "yellowCards"),
      redCards: numericStat(records, "redCards"),
      cleanSheets: numericStat(records, "cleanSheets"),
      goalsConceded: numericStat(records, "goalsConceded"),
      lastMatchAt: presenceStat(records.map((record) => record.statistics.lastMatchAt)),
      playerName: {
        nonNull: records.filter((record) => !record.nameMissing).length,
        nullCount: records.filter((record) => record.nameMissing).length,
        zeroCount: null,
        nonNullPercentage: percentage(records.filter((record) => !record.nameMissing).length, records.length),
      },
      providerTeamId: presenceStat(records.map((record) => record.providerTeamId)),
    },
    unresolvedClubMemberships: records.filter((record) => record.membership.classification === "UNRESOLVED_MEMBERSHIP").length,
    missingLastMatchAt: records.filter((record) => record.statistics.lastMatchAt === null).length,
    rawLastMatchTimestampZero: records.filter((record) => record.rawLastMatchTimestamp === 0).length,
    appearancesWithMissingLastMatchAt: records.filter(
      (record) => record.statistics.appearances !== null && record.statistics.appearances > 0 && record.statistics.lastMatchAt === null,
    ).length,
    playersWithChronologicalAnomalies: anomalyIds.size,
    chronologicalAnomalyEvents: anomalyEvents,
  };
}

function chronologicalEvents(record: ResearchPlayerRecord, cutoff: string): number {
  let events = 0;
  if (record.lastMatchTimestampInvalid) {
    events += 1;
  }
  if (record.statistics.lastMatchAt && Date.parse(record.statistics.lastMatchAt) > Date.parse(cutoff)) {
    events += 1;
  }
  if (record.normalizationIssues.some((issue) => issue.startsWith("negative_value:"))) {
    events += 1;
  }
  return events;
}

function numericStat(records: ResearchPlayerRecord[], field: ResearchStatisticField): FieldStat {
  const values = records.map((record) => record.statistics[field]);
  const nonNull = values.filter((value) => value !== null).length;
  return {
    nonNull,
    nullCount: values.length - nonNull,
    zeroCount: values.filter((value) => value === 0).length,
    nonNullPercentage: percentage(nonNull, values.length),
  };
}

function presenceStat(values: Array<string | null>): FieldStat {
  const nonNull = values.filter((value) => value !== null).length;
  return {
    nonNull,
    nullCount: values.length - nonNull,
    zeroCount: null,
    nonNullPercentage: percentage(nonNull, values.length),
  };
}

function percentage(nonNull: number, total: number): number | null {
  if (total === 0) {
    return null;
  }
  return Math.round((nonNull / total) * 10_000) / 100;
}
