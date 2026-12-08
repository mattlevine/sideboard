/**
 * Persist right-sidebar open/closed, width, and lower tab per worktree path.
 * Unset worktrees use stable defaults — never inherit another worktree's layout.
 */

const OPEN_BY_WORKTREE_KEY = 'sideboard.rightSidebarOpenByWorktree';
const WIDTH_BY_WORKTREE_KEY = 'sideboard.rightSidebarWidthByWorktree';
const LOWER_BY_WORKTREE_KEY = 'sideboard.rightSidebarLowerByWorktree';

export type RightSidebarLowerTab = 'setup' | 'run' | 'terminal';

const LOWER_TABS = new Set<RightSidebarLowerTab>(['setup', 'run', 'terminal']);
/** Legacy app-wide keys; only used when no worktree is selected (board view). */
const OPEN_GLOBAL_KEY = 'sideboard.rightSidebar';
const WIDTH_GLOBAL_KEY = 'sideboard.rightSidebarWidth';

const WIDTH_MIN = 240;
const WIDTH_MAX = 560;
export const RIGHT_SIDEBAR_WIDTH_FALLBACK = 340;

function normalizeWorktreeKey(key: string): string {
  return key.replace(/\/+$/, '');
}

/** Parked Setup / Run / shell reset only when the worktree changes, not on chat tab switch. */
export function shouldResetParkedSidebarPanes(
  prevWorktreeKey: string,
  nextWorktreeKey: string,
): boolean {
  return normalizeWorktreeKey(prevWorktreeKey) !== normalizeWorktreeKey(nextWorktreeKey);
}

function clampWidth(n: number): number {
  return Math.min(WIDTH_MAX, Math.max(WIDTH_MIN, Math.round(n)));
}

function readBoolMap(storageKey: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const nk = normalizeWorktreeKey(k);
      if (typeof v === 'boolean') out[nk] = v;
      else if (v === 0 || v === 1 || v === '0' || v === '1') out[nk] = v === 1 || v === '1';
    }
    return out;
  } catch {
    return {};
  }
}

function writeBoolMap(storageKey: string, map: Record<string, boolean>): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function readNumMap(storageKey: string): Record<string, number> {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        out[normalizeWorktreeKey(k)] = clampWidth(v);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeNumMap(storageKey: string, map: Record<string, number>): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function readGlobalOpen(fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(OPEN_GLOBAL_KEY);
    if (v === null) return fallback;
    return v === '1';
  } catch {
    return fallback;
  }
}

function writeGlobalOpen(open: boolean): void {
  try {
    localStorage.setItem(OPEN_GLOBAL_KEY, open ? '1' : '0');
  } catch {
    // ignore
  }
}

function readGlobalWidth(fallback: number): number {
  try {
    const raw = localStorage.getItem(WIDTH_GLOBAL_KEY);
    if (raw == null) return clampWidth(fallback);
    const n = Number(raw);
    if (!Number.isFinite(n)) return clampWidth(fallback);
    return clampWidth(n);
  } catch {
    return clampWidth(fallback);
  }
}

function writeGlobalWidth(width: number): void {
  try {
    localStorage.setItem(WIDTH_GLOBAL_KEY, String(clampWidth(width)));
  } catch {
    // ignore
  }
}

/**
 * Per-worktree open state. Missing entries use `fallback` (default open)
 * — they do NOT inherit the last toggle from another worktree.
 */
export function readRightSidebarOpen(
  worktreeKey: string | null | undefined,
  fallback = true,
): boolean {
  if (worktreeKey) {
    const map = readBoolMap(OPEN_BY_WORKTREE_KEY);
    const key = normalizeWorktreeKey(worktreeKey);
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      return map[key]!;
    }
    return fallback;
  }
  return readGlobalOpen(fallback);
}

/** Remember open state for this worktree only (or global when key is null). */
export function writeRightSidebarOpen(
  worktreeKey: string | null | undefined,
  open: boolean,
): void {
  if (worktreeKey) {
    const map = readBoolMap(OPEN_BY_WORKTREE_KEY);
    map[normalizeWorktreeKey(worktreeKey)] = open;
    writeBoolMap(OPEN_BY_WORKTREE_KEY, map);
    return;
  }
  writeGlobalOpen(open);
}

/** Per-worktree sidebar width; missing keys use fallback (then legacy global). */
export function readRightSidebarWidth(
  worktreeKey: string | null | undefined,
  fallback: number = RIGHT_SIDEBAR_WIDTH_FALLBACK,
): number {
  if (worktreeKey) {
    const map = readNumMap(WIDTH_BY_WORKTREE_KEY);
    const key = normalizeWorktreeKey(worktreeKey);
    const hit = map[key];
    if (typeof hit === 'number') return hit;
    return clampWidth(fallback);
  }
  return readGlobalWidth(fallback);
}

/** Remember width for this worktree only (or global when key is null). */
export function writeRightSidebarWidth(
  worktreeKey: string | null | undefined,
  width: number,
): void {
  const clamped = clampWidth(width);
  if (worktreeKey) {
    const map = readNumMap(WIDTH_BY_WORKTREE_KEY);
    map[normalizeWorktreeKey(worktreeKey)] = clamped;
    writeNumMap(WIDTH_BY_WORKTREE_KEY, map);
    return;
  }
  writeGlobalWidth(clamped);
}

function readLowerMap(): Record<string, RightSidebarLowerTab> {
  try {
    const raw = localStorage.getItem(LOWER_BY_WORKTREE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, RightSidebarLowerTab> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && LOWER_TABS.has(v as RightSidebarLowerTab)) {
        out[normalizeWorktreeKey(k)] = v as RightSidebarLowerTab;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Last Setup / Run / Terminal tab for this worktree, if any. */
export function readRightSidebarLower(
  worktreeKey: string | null | undefined,
): RightSidebarLowerTab | null {
  if (!worktreeKey) return null;
  return readLowerMap()[normalizeWorktreeKey(worktreeKey)] ?? null;
}

/** Remember the lower tab so switching worktrees restores Terminal (and its PTY). */
export function writeRightSidebarLower(
  worktreeKey: string | null | undefined,
  tab: RightSidebarLowerTab,
): void {
  if (!worktreeKey) return;
  const map = readLowerMap();
  map[normalizeWorktreeKey(worktreeKey)] = tab;
  try {
    localStorage.setItem(LOWER_BY_WORKTREE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

const SPLIT_BY_WORKTREE_KEY = 'sideboard.terminalSplitByWorktree';

export function readTerminalSplit(worktreeKey: string | null | undefined): boolean {
  if (!worktreeKey) return false;
  const map = readBoolMap(SPLIT_BY_WORKTREE_KEY);
  return map[normalizeWorktreeKey(worktreeKey)] === true;
}

export function writeTerminalSplit(
  worktreeKey: string | null | undefined,
  split: boolean,
): void {
  if (!worktreeKey) return;
  const map = readBoolMap(SPLIT_BY_WORKTREE_KEY);
  const key = normalizeWorktreeKey(worktreeKey);
  if (split) map[key] = true;
  else delete map[key];
  writeBoolMap(SPLIT_BY_WORKTREE_KEY, map);
}

const BESIDE_ARTIFACT_KEY = 'sideboard.rightSidebarBesideArtifact';

/**
 * Keep the workspace sidebar open beside an artifact / schema / files column.
 * One app-wide layout choice (it depends on the window, not the workspace). Default off:
 * the sidebar steps aside until the person brings it back once.
 */
export function readRightSidebarBesideArtifact(): boolean {
  try {
    return localStorage.getItem(BESIDE_ARTIFACT_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeRightSidebarBesideArtifact(beside: boolean): void {
  try {
    localStorage.setItem(BESIDE_ARTIFACT_KEY, beside ? '1' : '0');
  } catch {
    // ignore
  }
}

/**
 * Whether the workspace sidebar shows. Beside an artifact column it shows only when it
 * opened by itself for this view (`peek`), or the person keeps it there (`besideArtifact`)
 * and this workspace's sidebar is open.
 */
export function isRightSidebarShown(s: {
  available: boolean;
  artifactColumnOpen: boolean;
  open: boolean;
  peek: boolean;
  besideArtifact: boolean;
}): boolean {
  if (!s.available) return false;
  if (!s.artifactColumnOpen) return s.open;
  return s.peek || (s.besideArtifact && s.open);
}

/**
 * Closing the sidebar beside an artifact turns `besideArtifact` off only when that setting
 * is what was showing it. Closing a sidebar that opened by itself (setup failed, checks red)
 * leaves the setting alone.
 */
export function closeBesideArtifactClearsPref(s: { open: boolean; besideArtifact: boolean }): boolean {
  return s.besideArtifact && s.open;
}
