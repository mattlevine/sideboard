/**
 * Per-turn Grok Build (Cursor) model state for `cursor-runner.ts`: read the
 * account's catalog (short-lived disk cache, so a turn does not wait on
 * `Cursor.models.list` every time), fit the chat's pick to it, then step down
 * on each model / plan refusal from create, resume, send, or the run result.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appDataDir } from '../store/paths.js';
import { formatUnknownDetail } from './error-detail.js';
import {
  cursorModelsFromUnavailableError,
  fitCursorModelToCatalog,
  isCursorModelUnavailableError,
  nextCursorModelStep,
  type CursorCatalogModel,
} from './cursor-model-fallback.js';
import { buildCursorModelSelection, type CursorModelSelection } from './cursor-model-selection.js';

export const CURSOR_CATALOG_TTL_MS = 10 * 60_000;
const CURSOR_CATALOG_TIMEOUT_MS = 8_000;
/** Same-model pins, same-model bare, one other model — then give up. */
const MAX_MODEL_STEPS = 3;

export type ListCursorCatalog = (args: { apiKey: string }) => Promise<unknown>;

export function cursorCatalogCachePath(): string {
  return join(appDataDir(), 'cursor-model-catalog.json');
}

function keyHash(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
}

function slim(listed: unknown): CursorCatalogModel[] | null {
  if (!Array.isArray(listed)) return null;
  const models = (listed as CursorCatalogModel[])
    .filter((m) => m && typeof m.id === 'string' && m.id)
    .map(({ id, displayName, aliases, parameters, variants }) => ({
      id,
      displayName,
      aliases,
      parameters,
      variants,
    }));
  return models.length > 0 ? models : null;
}

function readCachedCatalog(file: string, apiKey: string, now: number): CursorCatalogModel[] | null {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { key?: string; at?: number; models?: unknown };
    if (raw.key !== keyHash(apiKey) || typeof raw.at !== 'number') return null;
    if (now - raw.at > CURSOR_CATALOG_TTL_MS || now < raw.at) return null;
    return slim(raw.models);
  } catch {
    return null;
  }
}

function writeCachedCatalog(file: string, apiKey: string, models: CursorCatalogModel[], now: number) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ key: keyHash(apiKey), at: now, models }));
    renameSync(tmp, file);
  } catch {
    /* cache is best-effort */
  }
}

/**
 * This account's model catalog, or null when it cannot be read in time.
 * `fresh` skips the cache (after a refusal, the plan may have changed).
 */
export async function loadCursorCatalog(
  list: ListCursorCatalog | undefined,
  apiKey: string | undefined,
  opts?: { fresh?: boolean; now?: number; cacheFile?: string },
): Promise<CursorCatalogModel[] | null> {
  if (!apiKey || !list) return null;
  const file = opts?.cacheFile ?? cursorCatalogCachePath();
  const now = opts?.now ?? Date.now();
  if (!opts?.fresh) {
    const cached = readCachedCatalog(file, apiKey, now);
    if (cached) return cached;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const listed = await Promise.race([
      list({ apiKey }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CURSOR_CATALOG_TIMEOUT_MS);
      }),
    ]);
    const models = slim(listed);
    if (models) writeCachedCatalog(file, apiKey, models, now);
    return models;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface CursorModelSwitcher {
  /** The selection to send on the next create / resume / send. */
  readonly model: CursorModelSelection;
  /** True when `err` was a model / plan refusal and a new selection is set. */
  switchOnRefusal(err: unknown): Promise<boolean>;
  /** Run `fn`, stepping the model down on each refusal until the budget runs out. */
  withFallback<T>(fn: () => Promise<T>): Promise<T>;
}

export function createCursorModelSwitcher(opts: {
  request: { model?: string | null; effort?: string | null; fast?: boolean };
  catalog: CursorCatalogModel[] | null;
  /** Fresh catalog read (bypasses the cache) — called once, on the first refusal. */
  reloadCatalog: () => Promise<CursorCatalogModel[] | null>;
  note: (line: string) => void;
}): CursorModelSwitcher {
  const { request, note } = opts;
  const build = (id: string | null | undefined, b?: { effort: boolean }) =>
    buildCursorModelSelection(id, {
      effort: b?.effort === false ? null : request.effort,
      fast: Boolean(request.fast),
    });
  let catalog = opts.catalog;
  const fitted = fitCursorModelToCatalog(build(request.model), catalog, (id) => build(id));
  if (fitted.notice) note(fitted.notice);
  let model = fitted.selection;
  const tried: CursorModelSelection[] = [model];
  let reloaded = false;
  let catalogIsFresh = false;

  async function switchOnRefusal(err: unknown): Promise<boolean> {
    if (tried.length > MAX_MODEL_STEPS) return false;
    const detail = formatUnknownDetail(err);
    if (!isCursorModelUnavailableError(detail)) return false;
    if (!reloaded) {
      reloaded = true;
      const fresh = await opts.reloadCatalog();
      if (fresh) [catalog, catalogIsFresh] = [fresh, true];
    }
    // A fresh catalog, else the SDK's own `Available models:` list, else the cached read.
    const fromError = cursorModelsFromUnavailableError(detail);
    const known = catalogIsFresh || fromError.length === 0 ? (catalog ?? fromError) : fromError;
    const step = nextCursorModelStep(model, known, build, tried);
    if (!step) return false;
    note(step.notice);
    model = step.selection;
    tried.push(model);
    return true;
  }

  return {
    get model() {
      return model;
    },
    switchOnRefusal,
    async withFallback<T>(fn: () => Promise<T>): Promise<T> {
      for (;;) {
        try {
          return await fn();
        } catch (err) {
          if (!(await switchOnRefusal(err))) throw err;
        }
      }
    },
  };
}

/**
 * The runner's one call: read this key's catalog (cached), fit the chat's pick
 * to the Grok Build plan, and step down on refusals. The runner passes
 * `models.model` on every create / resume / send so a resumed agent follows a
 * switch.
 */
export async function openCursorModelSwitcher(opts: {
  request: { model?: string | null; effort?: string | null; fast?: boolean };
  sdk: { Cursor?: { models?: { list?: ListCursorCatalog } } };
  apiKey: string | undefined;
  note: (line: string) => void;
}): Promise<CursorModelSwitcher> {
  const { apiKey } = opts;
  const models = opts.sdk.Cursor?.models;
  const list = models?.list ? (args: { apiKey: string }) => models.list!(args) : undefined;
  return createCursorModelSwitcher({
    request: opts.request,
    catalog: await loadCursorCatalog(list, apiKey),
    reloadCatalog: () => loadCursorCatalog(list, apiKey, { fresh: true }),
    note: opts.note,
  });
}
