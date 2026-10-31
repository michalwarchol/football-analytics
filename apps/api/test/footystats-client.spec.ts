import { describe, expect, it } from "vitest";
import { FootyStatsClient, ProviderRequestError } from "../src/ingestion/footystats/client.js";

const page = {
  success: true,
  pager: { current_page: 1, max_page: 2, results_per_page: 1, total_results: 2 },
  data: [{ id: 1 }],
};

describe("FootyStats client", () => {
  it("paginates league-matches with season_id and keeps the documented query parameter", async () => {
    const urls: string[] = [];
    const client = new FootyStatsClient({
      apiKey: "example",
      minIntervalMs: 0,
      fetchImpl: async (input) => {
        const url = String(input);
        urls.push(url);
        const pageNumber = Number(new URL(url).searchParams.get("page") ?? "1");
        return jsonResponse({
          ...page,
          pager: { ...page.pager, current_page: pageNumber, max_page: 2 },
          data: [{ id: pageNumber }],
        });
      },
    });

    const result = await client.fetchSeasonMatches("1625", 500);
    expect(result.matches).toEqual([{ id: 1 }, { id: 2 }]);
    expect(result.pages).toBe(2);
    expect(urls[0]).toContain("season_id=1625");
    expect(urls[0]).toContain("key=example");
    expect(urls[0]).not.toContain("league_id=");
  });

  it("retries a temporary failure and then accepts the next response", async () => {
    let calls = 0;
    const client = new FootyStatsClient({
      apiKey: "example",
      minIntervalMs: 0,
      maxRetries: 2,
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("unavailable", { status: 503 });
        }
        return jsonResponse({ ...page, pager: { ...page.pager, max_page: 1 } });
      },
    });
    const result = await client.leagueMatches({ seasonId: "1625" });
    expect(result.data).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it("does not retry a client error", async () => {
    let calls = 0;
    const client = new FootyStatsClient({
      apiKey: "example",
      minIntervalMs: 0,
      fetchImpl: async () => {
        calls += 1;
        return new Response("bad key", { status: 400 });
      },
    });
    await expect(client.leagueMatches({ seasonId: "1625" })).rejects.toBeInstanceOf(ProviderRequestError);
    expect(calls).toBe(1);
  });

  it("rejects an envelope that is not the documented object", async () => {
    const client = new FootyStatsClient({
      apiKey: "example",
      minIntervalMs: 0,
      fetchImpl: async () => jsonResponse([]),
    });
    await expect(client.leagueMatches({ seasonId: "1625" })).rejects.toBeInstanceOf(ProviderRequestError);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
