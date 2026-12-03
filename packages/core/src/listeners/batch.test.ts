import { describe, expect, it } from 'vitest';
import {
  emptyListenerBatchBuffer,
  formatListenerBatchLabel,
  formatListenerBatchWindow,
  listenerBatchCount,
  MAX_BATCH_LINES_PER_WAKE,
  parseListenerBatch,
  pushListenerBatchLines,
} from './batch.js';

describe('parseListenerBatch', () => {
  it('reads a schedule-style window from the first non-empty line', () => {
    expect(parseListenerBatch('15m\n')).toBe(900_000);
    expect(parseListenerBatch('\n  1h  \nignored')).toBe(3_600_000);
    expect(parseListenerBatch('30s')).toBe(30_000);
    expect(parseListenerBatch('1d')).toBe(86_400_000);
  });

  it('returns null for missing, empty, or invalid bodies (per-line)', () => {
    expect(parseListenerBatch(null)).toBeNull();
    expect(parseListenerBatch(undefined)).toBeNull();
    expect(parseListenerBatch('   \n')).toBeNull();
    expect(parseListenerBatch('hourly')).toBeNull();
    expect(parseListenerBatch('0m')).toBeNull();
    expect(parseListenerBatch('-5m')).toBeNull();
    expect(parseListenerBatch('1.5h')).toBeNull();
  });
});

describe('formatListenerBatchWindow', () => {
  it('uses the largest whole unit', () => {
    expect(formatListenerBatchWindow(3_600_000)).toBe('1h');
    expect(formatListenerBatchWindow(900_000)).toBe('15m');
    expect(formatListenerBatchWindow(5_400_000)).toBe('90m');
    expect(formatListenerBatchWindow(86_400_000)).toBe('1d');
    expect(formatListenerBatchWindow(45_000)).toBe('45s');
  });
});

describe('formatListenerBatchLabel', () => {
  it('shows the window and the buffered count only while lines wait', () => {
    expect(formatListenerBatchLabel(3_600_000, 0)).toBe('Batch 1h');
    expect(formatListenerBatchLabel(3_600_000, 3)).toBe('Batch 1h · 3 buffered');
    expect(formatListenerBatchLabel(null, 3)).toBeNull();
    expect(formatListenerBatchLabel(undefined, undefined)).toBeNull();
  });
});

describe('pushListenerBatchLines', () => {
  it('keeps the newest lines and counts the rest as omitted', () => {
    const buffer = emptyListenerBatchBuffer();
    const lines = Array.from({ length: MAX_BATCH_LINES_PER_WAKE + 3 }, (_, i) => `l${i}`);
    pushListenerBatchLines(buffer, lines);
    expect(buffer.lines).toHaveLength(MAX_BATCH_LINES_PER_WAKE);
    expect(buffer.lines[0]).toBe('l3');
    expect(buffer.omitted).toBe(3);
    expect(listenerBatchCount(buffer)).toBe(MAX_BATCH_LINES_PER_WAKE + 3);
  });
});
