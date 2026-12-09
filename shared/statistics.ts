export type Percentiles = { n: number; p50?: number; p95?: number; p99?: number };
export function percentiles(values: number[]): Percentiles {
  const sorted = values.slice().sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { n: sorted.length, p50: at(0.5), p95: sorted.length >= 20 ? at(0.95) : undefined, p99: sorted.length >= 100 ? at(0.99) : undefined };
}
