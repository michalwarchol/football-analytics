export interface Distribution {
  nonNull: number;
  nullCount: number;
  zeroCount: number;
  mean: number | null;
  median: number | null;
  standardDeviation: number | null;
  minimum: number | null;
  maximum: number | null;
  percentiles: { p05: number | null; p25: number | null; p50: number | null; p75: number | null; p95: number | null };
  constant: boolean;
  nearConstant: boolean;
}

export function summarizeDistribution(values: readonly (number | null)[]): Distribution {
  const present = values.filter((value): value is number => value !== null && Number.isFinite(value));
  const sorted = [...present].sort((left, right) => left - right);
  const mean = present.length === 0 ? null : present.reduce((sum, value) => sum + value, 0) / present.length;
  const variance =
    present.length < 2 || mean === null
      ? null
      : present.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (present.length - 1);
  const unique = new Set(present.map((value) => value.toString()));
  const counts = new Map<string, number>();
  for (const value of present) {
    const key = value.toString();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const dominant = counts.size === 0 ? 0 : Math.max(...counts.values());
  const standardDeviation = variance === null ? null : Math.sqrt(variance);
  const nearConstant =
    present.length >= 20 &&
    (dominant / present.length >= 0.95 || (standardDeviation !== null && mean !== null && mean !== 0 && Math.abs(standardDeviation / mean) < 0.01));
  return {
    nonNull: present.length,
    nullCount: values.length - present.length,
    zeroCount: present.filter((value) => value === 0).length,
    mean,
    median: percentile(sorted, 0.5),
    standardDeviation,
    minimum: sorted[0] ?? null,
    maximum: sorted.at(-1) ?? null,
    percentiles: {
      p05: percentile(sorted, 0.05),
      p25: percentile(sorted, 0.25),
      p50: percentile(sorted, 0.5),
      p75: percentile(sorted, 0.75),
      p95: percentile(sorted, 0.95),
    },
    constant: present.length > 0 && unique.size === 1,
    nearConstant: present.length > 0 && unique.size === 1 ? true : nearConstant,
  };
}

export function pearson(left: readonly number[], right: readonly number[]): number | null {
  if (left.length !== right.length || left.length < 3) {
    return null;
  }
  let sumLeft = 0;
  let sumRight = 0;
  let sumLeftSq = 0;
  let sumRightSq = 0;
  let sumProduct = 0;
  for (let index = 0; index < left.length; index += 1) {
    const x = left[index] ?? 0;
    const y = right[index] ?? 0;
    sumLeft += x;
    sumRight += y;
    sumLeftSq += x * x;
    sumRightSq += y * y;
    sumProduct += x * y;
  }
  const n = left.length;
  const numerator = n * sumProduct - sumLeft * sumRight;
  const denominator = Math.sqrt((n * sumLeftSq - sumLeft * sumLeft) * (n * sumRightSq - sumRight * sumRight));
  if (denominator === 0) {
    return null;
  }
  return numerator / denominator;
}

function percentile(sorted: readonly number[], probability: number): number | null {
  if (sorted.length === 0) {
    return null;
  }
  const index = (sorted.length - 1) * probability;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  const left = sorted[lower];
  const right = sorted[upper];
  if (left === undefined || right === undefined) {
    return null;
  }
  if (lower === upper) {
    return left;
  }
  return left * (1 - (index - lower)) + right * (index - lower);
}
