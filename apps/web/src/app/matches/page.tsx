"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { CompetitionSummary, MatchListItem, MatchStatus, Page } from "@football-analytics/shared";
import { EmptyState, ErrorState, LoadingState } from "@/components/states";
import { apiGet } from "@/lib/api";
import { formatUtc } from "@/lib/format";

const statuses: Array<MatchStatus | ""> = [
  "",
  "FINISHED",
  "SCHEDULED",
  "LIVE",
  "POSTPONED",
  "CANCELLED",
  "ABANDONED",
  "UNKNOWN",
];

export default function MatchesPage() {
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<MatchStatus | "">("");
  const [competitionId, setCompetitionId] = useState("");
  const [page, setPage] = useState(1);
  const competitions = useQuery({
    queryKey: ["competitions"],
    queryFn: () => apiGet<CompetitionSummary[]>("/api/competitions"),
  });
  const matches = useQuery({
    queryKey: ["matches", search, status, competitionId, page],
    queryFn: () => {
      const params = new URLSearchParams({ page: String(page), pageSize: "25" });
      if (search.trim()) params.set("search", search.trim());
      if (status) params.set("status", status);
      if (competitionId) params.set("competitionId", competitionId);
      return apiGet<Page<MatchListItem>>(`/api/matches?${params.toString()}`);
    },
  });

  return (
    <div className="space-y-4">
      <div className="grid gap-3 md:grid-cols-3">
        <input
          value={search}
          onChange={(event) => {
            setPage(1);
            setSearch(event.target.value);
          }}
          placeholder="Search team"
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm outline-none"
        />
        <select
          value={status}
          onChange={(event) => {
            setPage(1);
            setStatus(event.target.value as MatchStatus | "");
          }}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
        >
          {statuses.map((value) => (
            <option key={value || "all"} value={value}>
              {value || "All statuses"}
            </option>
          ))}
        </select>
        <select
          value={competitionId}
          onChange={(event) => {
            setPage(1);
            setCompetitionId(event.target.value);
          }}
          className="rounded-lg border border-border bg-card px-3 py-2 text-sm"
        >
          <option value="">All competitions</option>
          {(competitions.data ?? []).map((competition) => (
            <option key={competition.id} value={competition.id}>
              {competition.country} · {competition.name}
            </option>
          ))}
        </select>
      </div>
      {matches.isPending ? <LoadingState label="Loading matches…" /> : null}
      {matches.isError ? (
        <ErrorState message={matches.error instanceof Error ? matches.error.message : "Matches could not be loaded."} />
      ) : null}
      {matches.data && matches.data.total === 0 ? (
        <EmptyState message="No matches match these filters. Import data before expecting rows here." />
      ) : null}
      {matches.data && matches.data.total > 0 ? (
        <div className="overflow-x-auto rounded-xl border border-border">
          <table className="min-w-full text-left text-sm">
            <thead className="bg-card text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Competition</th>
                <th className="px-3 py-2 font-medium">Home</th>
                <th className="px-3 py-2 font-medium">Away</th>
                <th className="px-3 py-2 font-medium">Score</th>
                <th className="px-3 py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {matches.data.data.map((match) => (
                <tr key={match.id} className="border-t border-border">
                  <td className="px-3 py-2 whitespace-nowrap">
                    {formatUtc(match.kickoffTime, match.kickoffPrecision !== "DATE_ONLY")}
                    {match.kickoffPrecision !== "INSTANT" ? (
                      <span className="mt-1 block text-xs text-muted">{match.kickoffPrecision}</span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2">
                    {match.competition.name}
                    <span className="block text-xs text-muted">{match.season.name}</span>
                  </td>
                  <td className="px-3 py-2">{match.homeTeam.name}</td>
                  <td className="px-3 py-2">{match.awayTeam.name}</td>
                  <td className="px-3 py-2 font-mono">
                    {match.homeGoals === null || match.awayGoals === null
                      ? "–"
                      : `${match.homeGoals}–${match.awayGoals}`}
                  </td>
                  <td className="px-3 py-2">{match.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {matches.data && matches.data.total > matches.data.pageSize ? (
        <div className="flex items-center gap-3 text-sm">
          <button
            type="button"
            disabled={page === 1}
            onClick={() => setPage((current) => current - 1)}
            className="rounded-lg bg-card px-3 py-1.5 ring-1 ring-border disabled:opacity-40"
          >
            Previous
          </button>
          <span className="text-muted">
            Page {matches.data.page} of {Math.ceil(matches.data.total / matches.data.pageSize)}
          </span>
          <button
            type="button"
            disabled={page * matches.data.pageSize >= matches.data.total}
            onClick={() => setPage((current) => current + 1)}
            className="rounded-lg bg-card px-3 py-1.5 ring-1 ring-border disabled:opacity-40"
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  );
}
