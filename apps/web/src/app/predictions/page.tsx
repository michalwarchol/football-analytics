"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type {
  CompetitionSummary,
  DeployedModelSummary,
  Page,
  PredictionSummary,
  ProspectiveEvaluationSummary,
  UpcomingFixture,
} from "@football-analytics/shared";
import { EmptyState, ErrorState, LoadingState } from "@/components/states";
import { apiGet } from "@/lib/api";
import { formatUtc } from "@/lib/format";

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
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
  const upcoming = useQuery({
    queryKey: ["upcoming", competitionId, from],
    queryFn: () => {
      const params = new URLSearchParams({ page: "1", pageSize: "10" });
      if (competitionId) params.set("competitionId", competitionId);
      if (from) params.set("from", new Date(from).toISOString());
      return apiGet<Page<UpcomingFixture>>(`/api/fixtures/upcoming?${params.toString()}`);
    },
  });
  const predictions = useQuery({
    queryKey: ["predictions", competitionId, model, status, from, page],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), pageSize: "25" });
      if (competitionId) params.set("competitionId", competitionId);
      if (model) params.set("model", model);
      if (status) params.set("status", status);
      if (from) params.set("from", new Date(from).toISOString());
      return apiGet<Page<PredictionSummary>>(`/api/predictions?${params.toString()}`);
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
        {predictions.isPending ? <LoadingState label="Loading predictions…" /> : null}
        {predictions.isError ? (
          <ErrorState message={predictions.error instanceof Error ? predictions.error.message : "Predictions could not be loaded."} />
        ) : null}
        {predictions.data && predictions.data.total === 0 ? (
          <EmptyState message="No prospective predictions are stored yet. A dry run does not write this ledger." />
        ) : null}
        {predictions.data && predictions.data.total > 0 ? (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="min-w-full text-left text-sm">
              <thead className="bg-card text-muted">
                <tr>
                  <th className="px-3 py-2 font-medium">Created</th>
                  <th className="px-3 py-2 font-medium">Model</th>
                  <th className="px-3 py-2 font-medium">Home</th>
                  <th className="px-3 py-2 font-medium">Draw</th>
                  <th className="px-3 py-2 font-medium">Away</th>
                  <th className="px-3 py-2 font-medium">Freshness</th>
                  <th className="px-3 py-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody>
                {predictions.data.data.map((prediction) => (
                  <tr key={prediction.id} className="border-t border-border">
                    <td className="px-3 py-2 whitespace-nowrap">
                      {formatUtc(prediction.createdAt, true)} UTC
                      <span className="block text-xs text-muted">
                        {prediction.policyName} · {prediction.timing} · {prediction.recordStatus}
                      </span>
                    </td>
                    <td className="px-3 py-2">
                      {prediction.modelName}
                      <span className="block text-xs text-muted">{prediction.modelVersion}</span>
                    </td>
                    <td className="px-3 py-2 font-mono">{percent(prediction.homeWinProbability)}</td>
                    <td className="px-3 py-2 font-mono">{percent(prediction.drawProbability)}</td>
                    <td className="px-3 py-2 font-mono">{percent(prediction.awayWinProbability)}</td>
                    <td className="px-3 py-2">{prediction.freshnessStatus}</td>
                    <td className="px-3 py-2">
                      {prediction.actualResult
                        ? `${prediction.actualResult.homeGoals}–${prediction.actualResult.awayGoals}`
                        : prediction.resultStatus ?? "Pending"}
                    </td>
                  </tr>
                ))}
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
              Eligible predictions {evaluation.data.eligiblePredictions}. Completed matches {evaluation.data.completedMatches}.
              Pending {evaluation.data.pending}. Excluded {evaluation.data.excluded}. Identical-fixture comparison{" "}
              {evaluation.data.comparisonMatches}.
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
