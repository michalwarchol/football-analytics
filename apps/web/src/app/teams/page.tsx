"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import type { Page, TeamSummary } from "@football-analytics/shared";
import { EmptyState, ErrorState, LoadingState } from "@/components/states";
import { apiGet } from "@/lib/api";

export default function TeamsPage() {
  const [search, setSearch] = useState("");
  const teams = useQuery({
    queryKey: ["teams", search],
    queryFn: () => {
      const params = new URLSearchParams({ page: "1", pageSize: "100" });
      if (search.trim()) params.set("search", search.trim());
      return apiGet<Page<TeamSummary>>(`/api/teams?${params.toString()}`);
    },
  });

  return (
    <div className="space-y-4">
      <input
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder="Search teams"
        className="w-full rounded-lg border border-border bg-card px-3 py-2 text-sm outline-none md:max-w-sm"
      />
      {teams.isPending ? <LoadingState label="Loading teams…" /> : null}
      {teams.isError ? (
        <ErrorState message={teams.error instanceof Error ? teams.error.message : "Teams could not be loaded."} />
      ) : null}
      {teams.data && teams.data.total === 0 ? <EmptyState message="No teams have been imported yet." /> : null}
      {teams.data && teams.data.total > 0 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
          {teams.data.data.map((team) => (
            <li key={team.id} className="flex items-center justify-between bg-card px-4 py-3 text-sm">
              <span>{team.name}</span>
              <span className="text-muted">{team.country ?? "Country not supplied"}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {teams.data && teams.data.total > teams.data.data.length ? (
        <p className="text-sm text-muted">Showing the first {teams.data.data.length} of {teams.data.total} teams.</p>
      ) : null}
    </div>
  );
}
