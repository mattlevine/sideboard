/**
 * Fit a Cursor / Grok Build model selection to what the signed-in account can
 * actually run.
 *
 * Cursor became Grok Build on 2026-11-30. An account that moves to The X
 * Subscription can land on a lower tier (Free / Plus) where Auto, third-party
 * models, and per-model params (effort, Fast, context) are not offered — Plus
 * runs Grok and Composer "at fixed settings". Sideboard used to send Auto plus
 * explicit `fast` / `effort` params on every turn, so such an account failed
 * every turn with `Cannot use this model: …`.
 *
 * `Cursor.models.list()` is per-account: it returns only the models (and the
 * params each one accepts) that the plan allows. Use it to pick a model the
 * account has, and to drop params the catalog does not list.
 */
import type { CursorModelSelection } from './cursor-model-selection.js';

export interface CursorCatalogParamDef {
  id: string;
  values?: Array<{ value: string }>;
}

export interface CursorCatalogVariant {
  params?: Array<{ id: string; value: string }>;
}

/** The subset of the SDK `ModelListItem` this module reads. */
export interface CursorCatalogModel {
  id: string;
  displayName?: string;
  aliases?: string[];
  parameters?: CursorCatalogParamDef[];
  variants?: CursorCatalogVariant[];
}

export interface CursorModelFit {
  selection: CursorModelSelection;
  /** One line for the transcript when Sideboard changed the request. */
  notice: string | null;
}

const AUTO_ID = 'default';
const EFFORT_IDS = ['effort', 'reasoning_effort'] as const;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
/** First-party models every Grok Build tier includes (Free/Plus have no third-party). */
const FIRST_PARTY = /^(composer|grok)/i;

function sameId(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function findCursorCatalogModel(
  id: string,
  catalog: readonly CursorCatalogModel[],
): CursorCatalogModel | undefined {
  return (
    catalog.find((m) => sameId(m.id, id)) ??
    catalog.find((m) => m.aliases?.some((alias) => sameId(alias, id)))
  );
}

function displayName(id: string, catalog: readonly CursorCatalogModel[]): string {
  if (id === AUTO_ID) return 'Auto';
  return findCursorCatalogModel(id, catalog)?.displayName || id;
}

/**
 * The model to run when the requested one is not on the account's plan:
 * Auto when offered, else the first first-party model (Grok / Composer) in the
 * vendor's catalog order, else whatever the catalog lists first.
 */
export function cursorFallbackModelId(
  catalog: readonly CursorCatalogModel[],
  opts?: { exclude?: string | readonly string[] | null },
): string | null {
  const raw = opts?.exclude;
  const exclude = (typeof raw === 'string' ? [raw] : (raw ?? [])).map((id) => id.trim().toLowerCase());
  const usable = catalog.filter((m) => m.id && !exclude.includes(m.id.trim().toLowerCase()));
  if (usable.length === 0) return null;
  const auto = usable.find((m) => sameId(m.id, AUTO_ID));
  if (auto) return auto.id;
  return (usable.find((m) => FIRST_PARTY.test(m.id)) ?? usable[0]!).id;
}

/** Allowed values per param id, from `parameters` and `variants`. Null = catalog did not say. */
function allowedParams(model: CursorCatalogModel): Map<string, Set<string> | null> | null {
  if (model.parameters === undefined && model.variants === undefined) return null;
  const out = new Map<string, Set<string> | null>();
  for (const def of model.parameters ?? []) {
    if (!def?.id) continue;
    const values = Array.isArray(def.values) ? def.values.map((v) => v.value) : null;
    out.set(def.id, values && values.length > 0 ? new Set(values) : null);
  }
  for (const variant of model.variants ?? []) {
    for (const p of variant.params ?? []) {
      if (!p?.id) continue;
      const known = out.get(p.id);
      if (known === null) continue;
      const set = known ?? new Set<string>();
      set.add(p.value);
      out.set(p.id, set);
    }
  }
  return out;
}

/** Highest allowed effort at or below the request (else the lowest offered). */
function clampEffort(want: string, allowed: Set<string> | null): string | null {
  if (!allowed) return want;
  if (allowed.has(want)) return want;
  const at = EFFORT_ORDER.indexOf(want);
  const offered = EFFORT_ORDER.filter((v) => allowed.has(v));
  if (offered.length === 0) return null;
  const below = offered.filter((v) => EFFORT_ORDER.indexOf(v) <= at);
  return below.length > 0 ? below[below.length - 1]! : offered[0]!;
}

/** Keep only params the catalog lists for this model (renaming effort ↔ reasoning_effort). */
function fitParams(
  params: CursorModelSelection['params'],
  model: CursorCatalogModel,
): { params: CursorModelSelection['params']; dropped: string[] } {
  const allowed = allowedParams(model);
  if (!params || params.length === 0 || !allowed) return { params, dropped: [] };
  const kept: Array<{ id: string; value: string }> = [];
  const dropped: string[] = [];
  for (const p of params) {
    if ((EFFORT_IDS as readonly string[]).includes(p.id)) {
      const id = EFFORT_IDS.find((e) => allowed.has(e));
      const value = id ? clampEffort(p.value, allowed.get(id) ?? null) : null;
      if (id && value) {
        kept.push({ id, value });
        if (value !== p.value) dropped.push(`${p.id}=${p.value} (uses ${value})`);
      } else dropped.push(`${p.id}=${p.value}`);
      continue;
    }
    if (!allowed.has(p.id)) {
      dropped.push(`${p.id}=${p.value}`);
      continue;
    }
    const values = allowed.get(p.id) ?? null;
    if (values && !values.has(p.value)) {
      dropped.push(`${p.id}=${p.value}`);
      continue;
    }
    kept.push(p);
  }
  return { params: kept.length > 0 ? kept : undefined, dropped };
}

/**
 * Point the selection at a model the account's catalog lists, with only the
 * params that model accepts. An empty / missing catalog leaves the request
 * alone — the SDK's own check (and {@link isCursorModelUnavailableError}) is
 * the backstop.
 */
export function fitCursorModelToCatalog(
  requested: CursorModelSelection,
  catalog: readonly CursorCatalogModel[] | null | undefined,
  /** Rebuild the request for another model id (keeps Sideboard's per-model pins). */
  rebuild?: (id: string) => CursorModelSelection,
): CursorModelFit {
  if (!catalog || catalog.length === 0) return { selection: requested, notice: null };
  const hit = findCursorCatalogModel(requested.id, catalog);
  if (hit) {
    const { params, dropped } = fitParams(requested.params, hit);
    const selection: CursorModelSelection = params ? { id: hit.id, params } : { id: hit.id };
    // `fast=false` and `context` are Sideboard's own pins, not the user's pick.
    const chosen = dropped.filter((p) => p !== 'fast=false' && !p.startsWith('context='));
    const notice =
      chosen.length > 0
        ? `Grok Build: ${displayName(hit.id, catalog)} does not offer ${chosen.join(', ')} on this plan — running with the plan's setting.`
        : null;
    return { selection, notice };
  }
  const fallback = cursorFallbackModelId(catalog);
  if (!fallback) return { selection: requested, notice: null };
  const model = findCursorCatalogModel(fallback, catalog)!;
  // Rebuild for the fallback id so its own pins (`fast=false`, Grok 4.7's
  // `context=256k`) are present, then keep only what that model lists so a
  // fixed-settings tier is not handed a param.
  const { params } = fitParams((rebuild?.(model.id) ?? requested).params, model);
  return {
    selection: params ? { id: model.id, params } : { id: model.id },
    notice: cursorModelSwapNotice(requested.id, model.id, catalog),
  };
}

export function cursorModelSwapNotice(
  fromId: string,
  toId: string,
  catalog: readonly CursorCatalogModel[] = [],
): string {
  const from = displayName(fromId, catalog);
  const to = displayName(toId, catalog);
  return `Grok Build: ${from} is not on this account's plan — this turn uses ${to}. Pick a model in the agent options to change it.`;
}

/**
 * The SDK / backend rejected the model or one of its params (not a quota or
 * auth failure). `Cannot use this model: X. Available models: …` is the SDK's
 * local catalog check; the rest are plan / tier refusals from the backend.
 */
export function isCursorModelUnavailableError(detail: string | null | undefined): boolean {
  // "Model Context Protocol server … not found" is an MCP failure, not a model refusal.
  const text = (detail ?? '').toLowerCase().replace(/model context protocol/g, 'mcp');
  if (!text) return false;
  if (/usage limit|rate limit|too many requests|quota|unauthori[sz]ed|invalid (user )?api key/.test(text)) {
    return false;
  }
  return (
    /cannot use this model/.test(text) ||
    /(invalid|unknown|unsupported) model\b/.test(text) ||
    /\bmodel\b[^.\n]{0,60}\b(not (available|found|supported|enabled|included|allowed)|unavailable)\b/.test(
      text,
    ) ||
    /not (available|included|supported) (on|in|with|for) (your|the current|this|the) (plan|subscription|tier|account)/.test(
      text,
    ) ||
    // "Upgrade your plan" alone is often a quota wall; require it to name a model.
    (/\bmodels?\b/.test(text) && /(upgrade|requires?) .{0,40}(plan|subscription|premium|super|ultra)\b/.test(text)) ||
    /(invalid|unknown|unsupported) (model )?param/.test(text) ||
    /max mode .{0,60}(not available|only|requires)/.test(text)
  );
}

/** Ids from the SDK's `Available models: a, b, c.` tail, when present. */
export function cursorModelsFromUnavailableError(
  detail: string | null | undefined,
): CursorCatalogModel[] {
  const m = /available models:\s*([^\n]+?)(?:\.\s|\.$|$)/i.exec(detail ?? '');
  if (!m) return [];
  return m[1]!
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id) => ({ id }));
}

export interface CursorModelStep {
  selection: CursorModelSelection;
  notice: string;
}

function selectionKey(s: CursorModelSelection): string {
  return JSON.stringify([s.id.toLowerCase(), s.params ?? []]);
}

/**
 * The next selection to try after the backend refused `current`, skipping any
 * already tried. Same model first — Sideboard's pins only (`fast=false`,
 * `context`; drops the user's effort), then the model's bare defaults (only
 * reached when the plan refused the pins too, so it is a fixed-settings tier
 * with no Fast to bill) — then the plan's fallback model, rebuilt with its own
 * pins and fitted to the catalog.
 */
export function nextCursorModelStep(
  current: CursorModelSelection,
  known: readonly CursorCatalogModel[],
  build: (id: string, opts: { effort: boolean }) => CursorModelSelection,
  tried: readonly CursorModelSelection[],
): CursorModelStep | null {
  const triedKeys = new Set(tried.map(selectionKey));
  const fresh = (s: CursorModelSelection) => !triedKeys.has(selectionKey(s));
  const listed = findCursorCatalogModel(current.id, known);
  if (listed) {
    const { params } = fitParams(build(listed.id, { effort: false }).params, listed);
    const pins: CursorModelSelection = params ? { id: listed.id, params } : { id: listed.id };
    if (fresh(pins)) {
      return {
        selection: pins,
        notice: `Grok Build refused the settings for ${displayName(listed.id, known)} on this plan — retrying without the effort setting.`,
      };
    }
    const bare = { id: listed.id };
    if (fresh(bare)) {
      return {
        selection: bare,
        notice: `Grok Build refused the settings for ${displayName(listed.id, known)} on this plan — retrying with the model's defaults.`,
      };
    }
  }
  const nextId = cursorFallbackModelId(known, { exclude: [current.id, ...tried.map((t) => t.id)] });
  if (!nextId) return null;
  const model = findCursorCatalogModel(nextId, known)!;
  const { params } = fitParams(build(model.id, { effort: true }).params, model);
  return {
    selection: params ? { id: model.id, params } : { id: model.id },
    notice: cursorModelSwapNotice(current.id, model.id, known),
  };
}
