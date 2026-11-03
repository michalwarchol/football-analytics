"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type {
  CompetitionSummary,
  DeployedModelSummary,
  Page,
  PredictionFixtureGroup,
  PredictionSummary,
  ProspectiveEvaluationSummary,
  UpcomingFixture,
  UpcomingPredictionReport,
} from "@football-analytics/shared";
import { EmptyState, ErrorState, LoadingState } from "@/components/states";
import { apiGet } from "@/lib/api";
import { formatUtc } from "@/lib/format";

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function modelLines(group: PredictionFixtureGroup, modelName: string): string[] {
  const rows = group.predictions.filter((prediction) => prediction.modelName === modelName && prediction.recordStatus === "ACTIVE");
  if (rows.length === 0) return ["—"];
  return rows.map((row) => versionLine(row));
}

function versionLine(row: PredictionSummary): string {
  const role = row.predictionRole ?? "PRIMARY";
  return `${row.modelVersion} ${role} · ${row.actualLeadHours.toFixed(1)}h · ${row.freshnessStatus} · H ${percent(row.homeWinProbability)} · D ${percent(row.drawProbability)} · A ${percent(row.awayWinProbability)}`;
}

export default function PredictionsPage() {
  const [competitionId, setCompetitionId] = useState("");
  const [model, setModel] = useState("");
  const [status, setStatus] = useState("");
  const [from, setFrom] = useState("");
  const [page, setPage] = useState(1);
  const competitions = useQuery({
    queryKey: ["competitions"],
    queryFn: () => apiGet<CompetitionSummary[]>("/api/competitions"),
  });
  const models = useQuery({
    queryKey: ["prospective-models"],
    queryFn: () => apiGet<DeployedModelSummary[]>("/api/models/prospective"),
  });
  const opportunities = useQuery({
    queryKey: ["prediction-opportunities"],
    queryFn: () => apiGet<UpcomingPredictionReport>("/api/predictions/opportunities"),
  });
  const upcoming = useQuery({
    queryKey: ["upcoming", competitionId, from],
    queryFn: () => {
      const params = new URLSearchParams({ page: "1", pageSize: "10" });
      if (competitionId) params.set("competitionId", competitionId);
      if (from) params.set("from", new Date(from).toISOString());
      return apiGet<Page<UpcomingFixture>>(`/api/fixtures/upcoming?${params.toString()}`);
    },
  });
  const fixtures = useQuery({
    queryKey: ["prediction-fixtures", competitionId, model, status, from, page],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), pageSize: "25" });
      if (competitionId) params.set("competitionId", competitionId);
      if (model) params.set("model", model);
      if (status) params.set("status", status);
      if (from) params.set("from", new Date(from).toISOString());
      return apiGet<Page<PredictionFixtureGroup>>(`/api/predictions/fixtures?${params.toString()}`);
    },
  });
  const evaluation = useQuery({
    queryKey: ["prospective-evaluation"],
    queryFn: () => apiGet<ProspectiveEvaluationSummary>("/api/predictions/evaluation?policy=lead-24h"),
  });

  return (
    <div className="space-y-8">
      <section className="rounded-xl border border-border bg-card p-4 text-sm">
        <h2 className="text-lg font-medium">Prospective predictions</h2>
        <p className="mt-2 text-muted">
          Rows here are probabilities stored before kickoff. They are not guaranteed outcomes and they are not betting
          advice. Retrospective model reports stay separate from this ledger.
        </p>
      </section>
      <div className="grid gap-3 md:grid-cols-4">
        <select
          value={competitionId}
          onChange={(event) => {
            setPage(1);
            setCompetitionId(event.target.value);
          }}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
        >
          <option value="">All leagues</option>
          {(competitions.data ?? []).map((competition) => (
            <option key={competition.id} value={competition.id}>
              {competition.country} · {competition.name}
            </option>
          ))}
        </select>
        <select
          value={model}
          onChange={(event) => {
            setPage(1);
            setModel(event.target.value);
          }}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
        >
          <option value="">All models</option>
          <option value="xgboost_c">xgboost_c</option>
          <option value="elo">elo</option>
          {(models.data ?? [])
            .filter((item) => item.name !== "xgboost_c" && item.name !== "elo")
            .map((item) => (
              <option key={item.id} value={item.name}>
                {item.name}
              </option>
            ))}
        </select>
        <select
          value={status}
          onChange={(event) => {
            setPage(1);
            setStatus(event.target.value);
          }}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
        >
          <option value="">All statuses</option>
          <option value="ACTIVE">ACTIVE</option>
          <option value="SUPERSEDED">SUPERSEDED</option>
          <option value="INVALIDATED">INVALIDATED</option>
        </select>
        <input
          type="date"
          value={from}
          onChange={(event) => {
            setPage(1);
            setFrom(event.target.value);
          }}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
        />
      </div>
      <section className="space-y-3">
        <h2 className="text-lg font-medium">Upcoming prediction opportunities</h2>
        <p className="text-sm text-muted">
          The manual window opens 48 hours before kickoff and closes 6 hours before kickoff. The next run is a
          recommendation. It is not scheduled, and one daily run does not cover every later match.
        </p>
        {opportunities.isPending ? <LoadingState label="Loading prediction windows…" /> : null}
        {opportunities.isError ? (
          <ErrorState
            message={opportunities.error instanceof Error ? opportunities.error.message : "Prediction windows could not be loaded."}
          />
        ) : null}
        {opportunities.data && opportunities.data.currentlyEligible === 0 ? (
          <EmptyState message="No target-league fixture is inside the prediction window right now." />
        ) : null}
        {opportunities.data && opportunities.data.fixtures.length > 0 ? (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-card text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">Match</th>
                  <th className="px-3 py-2 font-medium">Kickoff</th>
                  <th className="px-3 py-2 font-medium">Hours</th>
                  <th className="px-3 py-2 font-medium">Eligibility</th>
                  <th className="px-3 py-2 font-medium">Window</th>
                  <th className="px-3 py-2 font-medium">Stored</th>
                </tr>
              </thead>
              <tbody>
                {opportunities.data.fixtures.map((fixture) => (
                  <tr key={fixture.matchId} className="border-t border-border align-top">
                    <td className="px-3 py-2">
                      {fixture.homeTeam} vs {fixture.awayTeam}
                      <span className="block text-xs text-muted">{fixture.competition}</span>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatUtc(fixture.kickoffTime, true)} UTC
                      <span className="block text-xs text-muted">{fixture.kickoffTimeWarsaw}</span>
                    </td>
                    <td className="px-3 py-2">{fixture.hoursUntilKickoff.toFixed(1)}</td>
                    <td className="px-3 py-2">
                      {fixture.eligibility}
                      <span className="block text-xs text-muted">{fixture.eligibilityReason}</span>
                    </td>
                    <td className="px-3 py-2 whitespace-nowrap text-xs">
                      {formatUtc(fixture.eligibleFrom, true)} UTC
                      <span className="block">until {formatUtc(fixture.eligibleUntil, true)} UTC</span>
                    </td>
                    <td className="px-3 py-2">
                      {fixture.predictionExists ? fixture.existingModelVersions.join(", ") : "None"}
                      <span className="block text-xs text-muted">{fixture.existingPolicy ?? fixture.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {opportunities.data ? <p className="text-sm">{opportunities.data.recommendation}</p> : null}
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-medium">Upcoming matches</h2>
        {upcoming.isPending ? <LoadingState label="Loading upcoming fixtures…" /> : null}
        {upcoming.isError ? (
          <ErrorState message={upcoming.error instanceof Error ? upcoming.error.message : "Upcoming fixtures could not be loaded."} />
        ) : null}
        {upcoming.data && upcoming.data.total === 0 ? (
          <EmptyState message="No upcoming fixtures are stored. Current-season data has to be imported before predictions can be made." />
        ) : null}
        {upcoming.data && upcoming.data.total > 0 ? (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-card text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">Kickoff</th>
                  <th className="px-3 py-2 font-medium">Match</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Stored predictions</th>
                </tr>
              </thead>
              <tbody>
                {upcoming.data.data.map((fixture) => (
                  <tr key={fixture.id} className="border-t border-border">
                    <td className="px-3 py-2 whitespace-nowrap">{formatUtc(fixture.kickoffTime, true)} UTC</td>
                    <td className="px-3 py-2">
                      {fixture.homeTeam.name} vs {fixture.awayTeam.name}
                      <span className="block text-xs text-muted">
                        {fixture.competition.name} · {fixture.season.name}
                      </span>
                    </td>
                    <td className="px-3 py-2">{fixture.status}</td>
                    <td className="px-3 py-2">{fixture.predictions.length}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-medium">Prediction ledger</h2>
        <p className="text-sm text-muted">
          Each row is one fixture. Primary and shadow versions stay separate. A stored row is a genuine prospective
          probability. Retrospective reports are not shown here. Superseded rows remain in the detail line and are not
          rewritten.
        </p>
        {fixtures.isPending ? <LoadingState label="Loading predictions…" /> : null}
        {fixtures.isError ? (
          <ErrorState message={fixtures.error instanceof Error ? fixtures.error.message : "Predictions could not be loaded."} />
        ) : null}
        {fixtures.data && fixtures.data.total === 0 ? (
          <EmptyState message="No prospective predictions are stored yet. A dry run does not write this ledger." />
        ) : null}
        {fixtures.data && fixtures.data.total > 0 ? (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-card text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">Match</th>
                  <th className="px-3 py-2 font-medium">Kickoff</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">XGBoost</th>
                  <th className="px-3 py-2 font-medium">Elo</th>
                  <th className="px-3 py-2 font-medium">Freshness</th>
                  <th className="px-3 py-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody>
                {fixtures.data.data.map((fixture) => {
                  const created = fixture.predictions[0];
                  return (
                    <tr key={fixture.matchId} className="border-t border-border align-top">
                      <td className="px-3 py-2">
                        {fixture.homeTeamName} vs {fixture.awayTeamName}
                        <span className="block text-xs text-muted">{fixture.competitionName}</span>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {formatUtc(fixture.kickoffTime, true)} UTC
                        <span className="block text-xs text-muted">
                          {created ? `${created.policyName} · ${created.actualLeadHours.toFixed(1)}h lead · ${created.timing}` : ""}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        {fixture.matchStatus}
                        <span className="block text-xs text-muted">{fixture.pending ? "Pending outcome" : "Completed outcome"}</span>
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">
                        {modelLines(fixture, "xgboost_c").map((line) => (
                          <span key={line} className="block">
                            {line}
                          </span>
                        ))}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs">
                        {modelLines(fixture, "elo").map((line) => (
                          <span key={line} className="block">
                            {line}
                          </span>
                        ))}
                      </td>
                      <td className="px-3 py-2">
                        {created?.freshnessStatus ?? "—"}
                        <span className="block text-xs text-muted">{created?.predictionReadiness}</span>
                      </td>
                      <td className="px-3 py-2">
                        {fixture.actualResult
                          ? `${fixture.actualResult.homeGoals}–${fixture.actualResult.awayGoals} (${fixture.actualOutcome})`
                          : "Pending"}
                        {fixture.comparison.length > 0 ? (
                          <span className="block text-xs text-muted">
                            {fixture.comparison.map((item) =>
                              `${item.modelName} ${item.modelVersion} ${item.predictionRole ?? "PRIMARY"} log loss ${
                                item.logLoss === null ? "—" : item.logLoss.toFixed(3)
                              } Brier ${item.brierScore === null ? "—" : item.brierScore.toFixed(3)}`,
                            ).join(" · ")}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </section>
      <section className="rounded-xl border border-border bg-card p-4">
        <h2 className="text-lg font-medium">Prospective performance</h2>
        <p className="mt-2 text-sm text-muted">
          This summary uses only the on-time {evaluation.data?.policyName ?? "lead-24h"} policy. It is not the
          retrospective validation report.
        </p>
        {evaluation.isPending ? <LoadingState label="Loading evaluation…" /> : null}
        {evaluation.isError ? (
          <ErrorState message={evaluation.error instanceof Error ? evaluation.error.message : "Evaluation could not be loaded."} />
        ) : null}
        {evaluation.data ? (
          <div className="mt-4 space-y-3 text-sm">
            <p>
              Prospective predictions {evaluation.data.eligiblePredictions}. Completed matches {evaluation.data.completedMatches}.
              Pending {evaluation.data.pending}. Excluded {evaluation.data.excluded}. Identical-fixture comparison{" "}
              {evaluation.data.comparisonMatches}. Unverified freshness {evaluation.data.unverifiedPredictions}.
              Stale {evaluation.data.stalePredictions}. Missed windows {evaluation.data.missedWindows}. Discovered after the
              window {evaluation.data.discoveredLate}. Open windows {evaluation.data.openWindows}.
            </p>
            {evaluation.data.perModel.length === 0 ? (
              <p className="text-muted">No completed prospective results are attached yet.</p>
            ) : (
              <ul className="space-y-2">
                {evaluation.data.perModel.map((item) => (
                  <li key={item.modelName}>
                    {item.modelName}: matches {item.matches}
                    {item.logLoss === null ? "" : `, log loss ${item.logLoss.toFixed(4)}`}
                    {item.brierScore === null ? "" : `, Brier ${item.brierScore.toFixed(4)}`}
                    {item.accuracy === null ? "" : `, accuracy ${(item.accuracy * 100).toFixed(1)}%`}
                  </li>
                ))}
              </ul>
            )}
            <p>{evaluation.data.statement}</p>
          </div>
        ) : null}
      </section>
    </div>
  );
}
