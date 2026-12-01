import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CursorCatalogModel } from './cursor-model-fallback.js';
import {
  CURSOR_CATALOG_TTL_MS,
  createCursorModelSwitcher,
  loadCursorCatalog,
} from './cursor-model-switch.js';

const PLUS: CursorCatalogModel[] = [
  { id: 'grok-4.7', displayName: 'Grok 4.7' },
  { id: 'composer-2.5', displayName: 'Composer 2.5' },
];

describe('loadCursorCatalog', () => {
  let dir: string;
  let cacheFile: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cursor-catalog-'));
    cacheFile = join(dir, 'catalog.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reuses a fresh read for the same key instead of listing every turn', async () => {
    const list = vi.fn(async () => PLUS);
    expect(await loadCursorCatalog(list, 'key-a', { cacheFile, now: 1_000 })).toEqual(PLUS);
    expect(await loadCursorCatalog(list, 'key-a', { cacheFile, now: 2_000 })).toEqual(PLUS);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('lists again for another key, after the TTL, or when asked for a fresh read', async () => {
    const list = vi.fn(async () => PLUS);
    await loadCursorCatalog(list, 'key-a', { cacheFile, now: 1_000 });
    await loadCursorCatalog(list, 'key-b', { cacheFile, now: 1_000 });
    await loadCursorCatalog(list, 'key-b', { cacheFile, now: 1_000 + CURSOR_CATALOG_TTL_MS + 1 });
    await loadCursorCatalog(list, 'key-b', { cacheFile, now: 1_000 + CURSOR_CATALOG_TTL_MS + 2, fresh: true });
    expect(list).toHaveBeenCalledTimes(4);
  });

  it('returns null without a key, an SDK list, or a readable catalog', async () => {
    expect(await loadCursorCatalog(async () => PLUS, undefined, { cacheFile })).toBeNull();
    expect(await loadCursorCatalog(undefined, 'key', { cacheFile })).toBeNull();
    expect(
      await loadCursorCatalog(async () => {
        throw new Error('offline');
      }, 'key', { cacheFile }),
    ).toBeNull();
  });
});

describe('createCursorModelSwitcher', () => {
  const refusal = new Error(
    'Cannot use this model: grok-4.7. Available models: grok-4.7, composer-2.5.',
  );

  it('keeps fast=false and context on a same-model retry, then steps on', async () => {
    const note = vi.fn();
    const models = createCursorModelSwitcher({
      request: { model: 'grok-4.7', effort: 'high', fast: false },
      catalog: null,
      reloadCatalog: async () => null,
      note,
    });
    const seen: unknown[] = [];
    const result = await models.withFallback(async () => {
      seen.push(models.model);
      if (seen.length < 3) throw refusal;
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(seen).toEqual([
      {
        id: 'grok-4.7',
        params: [
          { id: 'context', value: '256k' },
          { id: 'reasoning_effort', value: 'high' },
          { id: 'fast', value: 'false' },
        ],
      },
      {
        id: 'grok-4.7',
        params: [
          { id: 'context', value: '256k' },
          { id: 'fast', value: 'false' },
        ],
      },
      { id: 'grok-4.7' },
    ]);
    expect(note).toHaveBeenCalledTimes(2);
  });

  it('gives up after its step budget and rethrows', async () => {
    const models = createCursorModelSwitcher({
      request: { model: 'grok-4.7', fast: false },
      catalog: null,
      reloadCatalog: async () => null,
      note: () => {},
    });
    let calls = 0;
    await expect(
      models.withFallback(async () => {
        calls += 1;
        throw refusal;
      }),
    ).rejects.toBe(refusal);
    expect(calls).toBeLessThanOrEqual(4);
  });

  it('does not switch on quota or auth errors', async () => {
    const models = createCursorModelSwitcher({
      request: { model: null, fast: false },
      catalog: PLUS,
      reloadCatalog: async () => PLUS,
      note: () => {},
    });
    expect(await models.switchOnRefusal(new Error('usage limit reached'))).toBe(false);
    expect(await models.switchOnRefusal(new Error('Unauthorized'))).toBe(false);
  });
});
