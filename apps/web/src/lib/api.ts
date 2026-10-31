export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://127.0.0.1:3001";

export async function apiGet<T>(path: string): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`The API returned ${response.status} for ${path}. Is the backend running on ${API_URL}?`);
  }
  return (await response.json()) as T;
}
