import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseComputerUseWindow, type ComputerUseWindow } from './bridge.js';

const execFileAsync = promisify(execFile);

/** An on-screen layer-0 window, its owner's process name, and its owner's pid when known. */
export type ListedWindow = ComputerUseWindow & { owner: string; pid?: number };

/** The app that receives typed keys. */
export type FrontmostApp = { pid: number; name: string };

/**
 * JXA: every visible on-screen layer-0 window, front to back, as JSON.
 * Owner names and bounds do not need screen recording permission.
 */
const LIST_WINDOWS_JXA = `ObjC.import('CoreGraphics');
ObjC.import('Foundation');
function run() {
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0));
  const out = [];
  for (let i = 0; i < list.count; i++) {
    const w = list.objectAtIndex(i);
    if (ObjC.unwrap(w.objectForKey('kCGWindowLayer')) !== 0) continue;
    if (ObjC.unwrap(w.objectForKey('kCGWindowAlpha')) === 0) continue;
    const b = w.objectForKey('kCGWindowBounds');
    out.push({ id: ObjC.unwrap(w.objectForKey('kCGWindowNumber')), owner: ObjC.unwrap(w.objectForKey('kCGWindowOwnerName')) || '', pid: ObjC.unwrap(w.objectForKey('kCGWindowOwnerPID')), x: Math.round(ObjC.unwrap(b.objectForKey('X'))), y: Math.round(ObjC.unwrap(b.objectForKey('Y'))), width: Math.round(ObjC.unwrap(b.objectForKey('Width'))), height: Math.round(ObjC.unwrap(b.objectForKey('Height'))) });
  }
  return JSON.stringify(out);
}`;

/** Parse the JXA output. Drops entries that are not a valid window, keeping order. */
export function parseWindowList(stdout: string): ListedWindow[] {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout.trim() || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: ListedWindow[] = [];
  for (const item of raw) {
    const win = parseComputerUseWindow(item);
    if (!win) continue;
    const { owner, pid } = item as Record<string, unknown>;
    out.push({
      ...win,
      owner: typeof owner === 'string' ? owner.slice(0, 120) : '',
      ...(typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? { pid } : {}),
    });
  }
  return out;
}

export function containsPoint(win: ComputerUseWindow, x: number, y: number): boolean {
  return x >= win.x && y >= win.y && x < win.x + win.width && y < win.y + win.height;
}

/** Topmost window (the list is front to back) whose bounds hold the screen point. */
export function topWindowAt(windows: ListedWindow[], x: number, y: number): ListedWindow | null {
  return windows.find((win) => containsPoint(win, x, y)) ?? null;
}

export async function macosListWindows(): Promise<ListedWindow[]> {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', LIST_WINDOWS_JXA]);
  return parseWindowList(String(stdout));
}

const FRONTMOST_APP_JXA = `ObjC.import('AppKit');
function run() {
  const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (app.isNil()) return '';
  return JSON.stringify({ pid: app.processIdentifier, name: ObjC.unwrap(app.localizedName) || '' });
}`;

export function parseFrontmostApp(stdout: string): FrontmostApp | null {
  try {
    const raw = JSON.parse(stdout.trim() || 'null') as Record<string, unknown> | null;
    if (!raw || typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    return { pid: raw.pid, name: typeof raw.name === 'string' ? raw.name.slice(0, 120) : '' };
  } catch {
    return null;
  }
}

/** The active app, which macOS sends typed keys to. */
export async function macosFrontmostApp(): Promise<FrontmostApp | null> {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', FRONTMOST_APP_JXA]);
  return parseFrontmostApp(String(stdout));
}
