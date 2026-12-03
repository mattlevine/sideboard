/**
 * Node-free batch window label, shared by the host wake prompt and the
 * Settings row (renderer alias `@sideboard/listener-batch-window`).
 * Keep this file free of imports so the renderer bundle stays Node-free.
 */

const UNITS: Array<[string, number]> = [
  ['d', 86_400_000],
  ['h', 3_600_000],
  ['m', 60_000],
  ['s', 1_000],
];

/** `3600000` → `1h`; picks the largest whole unit. */
export function formatListenerBatchWindow(ms: number): string {
  for (const [unit, size] of UNITS) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${Math.max(1, Math.round(ms / 1_000))}s`;
}

/** Settings meta label: `Batch 1h`, plus `· N buffered` while lines wait. Null when not batched. */
export function formatListenerBatchLabel(
  batchWindowMs: number | null | undefined,
  bufferedCount: number | null | undefined,
): string | null {
  if (batchWindowMs == null || !Number.isFinite(batchWindowMs) || !(batchWindowMs > 0)) return null;
  const window = formatListenerBatchWindow(batchWindowMs);
  const buffered =
    typeof bufferedCount === 'number' && Number.isFinite(bufferedCount) && bufferedCount > 0
      ? bufferedCount
      : 0;
  return buffered > 0 ? `Batch ${window} · ${buffered} buffered` : `Batch ${window}`;
}
