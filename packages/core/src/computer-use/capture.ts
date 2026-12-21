import { execFile } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { parseComputerUseWindow, type ComputerUseWindow } from './bridge.js';
import type { ComputerUseResult, ComputerUseRunner } from './computer-use.js';
import type { ListedWindow } from './window-list.js';
import {
  EVIDENCE_SIDES,
  evidenceFile,
  isEvidenceSide,
  latestPairBefore,
  type EvidenceSide,
} from './evidence.js';
import { pngPointSize, pointGeometry, visibleChange } from './png.js';

const execFileAsync = promisify(execFile);

/** Default `window`: the process name of a dev Electron app. */
export const DEFAULT_WINDOW_OWNER = 'Electron';

/** Schema field descriptions every harness's computer_use shares. */
export const COMPUTER_USE_FIELDS = {
  x: 'click, scroll: window points from the top-left',
  y: 'click, scroll: window points from the top-left',
  full: 'The whole display, which can show private windows; x and y become screen points',
  windowId: 'click, scroll, type, key: windowId from the screenshot',
  dx: 'Points; positive is right',
  dy: 'Points; positive is down',
  modifiers: 'command, shift, option, control',
  evidence: 'capture: before or after',
  label: 'capture: kebab-case surface name; a before and after with the same label pair up',
  window: 'Process name of the app under test. Default Electron; Simulator for the phone',
} as const;

/** The shared fields as zod, for the MCP tool and the Claude SDK hook. */
export const COMPUTER_USE_ZOD = {
  x: z.number().optional().describe(COMPUTER_USE_FIELDS.x),
  y: z.number().optional().describe(COMPUTER_USE_FIELDS.y),
  full: z.boolean().optional().describe(COMPUTER_USE_FIELDS.full),
  windowId: z.number().optional().describe(COMPUTER_USE_FIELDS.windowId),
  dx: z.number().optional().describe(COMPUTER_USE_FIELDS.dx),
  dy: z.number().optional().describe(COMPUTER_USE_FIELDS.dy),
  modifiers: z.array(z.string()).optional().describe(COMPUTER_USE_FIELDS.modifiers),
  evidence: z.enum(EVIDENCE_SIDES).optional().describe(COMPUTER_USE_FIELDS.evidence),
  label: z.string().optional().describe(COMPUTER_USE_FIELDS.label),
  window: z.string().optional().describe(COMPUTER_USE_FIELDS.window),
};

/**
 * Frontmost window of the `window` input (default Electron), or the error to
 * return. appPath costs a `ps` call, so click and scroll skip it.
 */
export async function findOwnerWindow(
  rec: Record<string, unknown>,
  runner: ComputerUseRunner,
  withAppPath = false,
): Promise<{ owner: string; win: FoundWindow } | { error: string }> {
  const owner =
    typeof rec.window === 'string' && rec.window.trim()
      ? rec.window.trim().slice(0, 80)
      : DEFAULT_WINDOW_OWNER;
  const win = await (withAppPath
    ? runner.findWindow(owner, { appPath: true })
    : runner.findWindow(owner));
  if (win) return { owner, win };
  return {
    error: `No on-screen ${owner} window. Start the app under test, bring its window forward, or pass window (its process name).`,
  };
}

/** The window a click, scroll, type, or key targets, and the window list to check it against. */
export async function targetWindow(
  rec: Record<string, unknown>,
  runner: ComputerUseRunner,
): Promise<{ win: ListedWindow; owner: string; windows: ListedWindow[] } | { error: string }> {
  if (rec.windowId !== undefined) {
    const id = typeof rec.windowId === 'number' && Number.isFinite(rec.windowId) ? rec.windowId : null;
    const windows = await runner.listWindows();
    const win = windows.find((w) => w.id === id);
    if (!win) {
      return { error: `Window ${String(rec.windowId)} is no longer on screen. Take a new screenshot and use its windowId.` };
    }
    return { win, owner: win.owner, windows };
  }
  const found = await findOwnerWindow(rec, runner);
  if ('error' in found) return found;
  const windows = await runner.listWindows();
  return { win: { ...found.win, owner: found.owner }, owner: found.owner, windows };
}

/** A note when a default Electron window runs from outside this worktree, so it may be another worktree's Dev app. */
export function otherWorktreeNote(owner: string, win: FoundWindow, cwd: string): string | undefined {
  if (owner !== DEFAULT_WINDOW_OWNER || !win.appPath || win.appPath.startsWith(cwd + sep)) return undefined;
  return `That Electron app runs from ${win.appPath}, not this worktree, so it may be another worktree's Dev app. Bring yours forward and retake.`;
}

/** A window `findWindow` picked: its id and bounds, plus what tells a person which one it is. */
export type FoundWindow = ComputerUseWindow & {
  title: string;
  pid: number;
  /** Executable of the owning process, when known. A dev Electron runs from its worktree. */
  appPath?: string;
};

function captureMessage(side: EvidenceSide, label: string): string {
  const next =
    side === 'before'
      ? `Make the change, exercise it, then capture evidence after with label ${label}.`
      : 'The person sees this pair side by side in the Proof tab.';
  return `${next} Read the PNG to check it shows the surface. It stays under .context/ and is never committed.`;
}

/** False only when the after has no change from the before beyond a caret. Unreadable files count as a change. */
function afterShowsChange(beforeFile: string, afterFile: string): boolean {
  try {
    const change = visibleChange(readFileSync(beforeFile), readFileSync(afterFile));
    return change ? change.changed : true;
  } catch {
    return true;
  }
}

/** Point size of a capture already on disk, or null when it cannot be read. */
function pngGeometryOf(file: string): { width: number; height: number } | null {
  try {
    return pointGeometry(pngPointSize(readFileSync(file)));
  } catch {
    return null;
  }
}

/** `computer_use` capture: one window, tagged before or after, under `.context/evidence/`. */
export async function performCapture(opts: {
  cwd: string;
  input: Record<string, unknown>;
  runner: ComputerUseRunner;
  now?: number;
}): Promise<ComputerUseResult> {
  const rec = opts.input;
  if (!isEvidenceSide(rec.evidence)) {
    return { ok: false, error: 'capture requires evidence before or after' };
  }
  const found = await findOwnerWindow(rec, opts.runner, true);
  if ('error' in found) return { ok: false, error: found.error };
  const { owner, win } = found;
  if (!isAbsolute(opts.cwd)) return { ok: false, error: 'capture needs the worktree path' };
  const file = evidenceFile(opts.cwd, rec.label, rec.evidence, opts.now ?? Date.now());
  const geo = pointGeometry(await opts.runner.captureWindow(win, file.absolute));
  const before =
    rec.evidence === 'after' ? await latestPairBefore(opts.cwd, file.label) : null;
  // Before/after is proof of a UI change: an after that looks like its before is not saved.
  if (before && !afterShowsChange(join(opts.cwd, before.path), file.absolute)) {
    rmSync(file.absolute, { force: true });
    return {
      ok: false,
      error: `No UI change: this after looks the same as the before of ${file.label} (nothing beyond a blinking caret differs), so it was not saved. Capture after once the change shows in the window. With no visible change, there is no before/after.`,
    };
  }
  const beforeGeo = before ? pngGeometryOf(join(opts.cwd, before.path)) : null;
  const beforeSize =
    beforeGeo && (beforeGeo.width !== geo.width || beforeGeo.height !== geo.height)
      ? { width: beforeGeo.width, height: beforeGeo.height }
      : undefined;
  const notes = [
    beforeSize &&
      `This after is ${geo.width}×${geo.height} pt but its before was ${beforeSize.width}×${beforeSize.height} pt: check both show the same window, or retake.`,
    otherWorktreeNote(owner, win, opts.cwd),
  ].filter(Boolean);
  const title = win.title || 'untitled';
  return {
    ok: true,
    action: 'capture',
    path: file.relative,
    evidence: rec.evidence,
    label: file.label,
    windowTitle: win.title,
    ...(beforeSize ? { beforeSize } : {}),
    width: geo.width,
    height: geo.height,
    scale: geo.scale,
    message: [
      `Saved only the ${owner} window "${title}" (${geo.width}×${geo.height} pt) as ${rec.evidence} evidence for ${file.label}.`,
      ...notes,
      captureMessage(rec.evidence, file.label),
    ].join(' '),
  };
}

/**
 * JXA: frontmost on-screen, layer-0 window of one process name, as JSON.
 * CGWindowListCopyWindowInfo lists front to back. Owner names and bounds do
 * not need screen recording permission.
 */
const FIND_WINDOW_JXA = `ObjC.import('CoreGraphics');
ObjC.import('Foundation');
function run(argv) {
  const owner = argv[0];
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0));
  for (let i = 0; i < list.count; i++) {
    const w = list.objectAtIndex(i);
    if (ObjC.unwrap(w.objectForKey('kCGWindowOwnerName')) !== owner) continue;
    if (ObjC.unwrap(w.objectForKey('kCGWindowLayer')) !== 0) continue;
    const b = w.objectForKey('kCGWindowBounds');
    const width = Math.round(ObjC.unwrap(b.objectForKey('Width')));
    const height = Math.round(ObjC.unwrap(b.objectForKey('Height')));
    if (width < 120 || height < 80) continue;
    return JSON.stringify({ id: ObjC.unwrap(w.objectForKey('kCGWindowNumber')), x: Math.round(ObjC.unwrap(b.objectForKey('X'))), y: Math.round(ObjC.unwrap(b.objectForKey('Y'))), width: width, height: height, title: ObjC.unwrap(w.objectForKey('kCGWindowName')) || '', pid: ObjC.unwrap(w.objectForKey('kCGWindowOwnerPID')) });
  }
  return '';
}`;

export function parseFoundWindow(stdout: string): FoundWindow | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const win = parseComputerUseWindow(raw);
    if (!win) return null;
    const title = typeof raw.title === 'string' ? raw.title.slice(0, 200) : '';
    const pid = typeof raw.pid === 'number' && Number.isInteger(raw.pid) ? raw.pid : 0;
    return { ...win, title, pid };
  } catch {
    return null;
  }
}

/** Frontmost window of `owner`, with the owning executable's path when asked. */
export async function macosFindWindow(
  owner: string,
  opts: { appPath?: boolean } = {},
): Promise<FoundWindow | null> {
  const { stdout } = await execFileAsync('osascript', [
    '-l',
    'JavaScript',
    '-e',
    FIND_WINDOW_JXA,
    owner,
  ]);
  const win = parseFoundWindow(String(stdout));
  if (!win || win.pid <= 0 || !opts.appPath) return win;
  try {
    // comm is the full executable path on macOS.
    const ps = await execFileAsync('ps', ['-o', 'comm=', '-p', String(win.pid)]);
    const appPath = String(ps.stdout).trim();
    return appPath ? { ...win, appPath } : win;
  } catch {
    return win;
  }
}
