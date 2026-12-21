import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseComputerUseWindow, type ComputerUseWindow } from './bridge.js';

const execFileAsync = promisify(execFile);

/** An on-screen layer-0 window, its owner's process name, and its owner's pid and title when known. */
export type ListedWindow = ComputerUseWindow & { owner: string; pid?: number; title?: string };

/** Where typed keys land: the frontmost app, and its focused window (null when Accessibility reports none). */
export type KeyFocus = {
  pid: number;
  name: string;
  window: { x: number; y: number; width: number; height: number; title: string } | null;
};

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
    out.push({ id: ObjC.unwrap(w.objectForKey('kCGWindowNumber')), owner: ObjC.unwrap(w.objectForKey('kCGWindowOwnerName')) || '', pid: ObjC.unwrap(w.objectForKey('kCGWindowOwnerPID')), title: ObjC.unwrap(w.objectForKey('kCGWindowName')) || '', x: Math.round(ObjC.unwrap(b.objectForKey('X'))), y: Math.round(ObjC.unwrap(b.objectForKey('Y'))), width: Math.round(ObjC.unwrap(b.objectForKey('Width'))), height: Math.round(ObjC.unwrap(b.objectForKey('Height'))) });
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
    const { owner, pid, title } = item as Record<string, unknown>;
    out.push({
      ...win,
      owner: typeof owner === 'string' ? owner.slice(0, 120) : '',
      ...(typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? { pid } : {}),
      ...(typeof title === 'string' && title ? { title: title.slice(0, 200) } : {}),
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

/**
 * AppleScript via System Events (Accessibility): the frontmost process and
 * its focused window, which is where typed keys land. Tab-separated: pid,
 * name, then x, y, width, height, title of the focused window when there is
 * one. Window titles go last because they may hold any character.
 */
const KEY_FOCUS_SCRIPT = `tell application "System Events"
  set p to first application process whose frontmost is true
  set out to ((unix id of p) as text) & tab & (name of p)
  try
    set w to value of attribute "AXFocusedWindow" of p
    set {x, y} to position of w
    set {ww, hh} to size of w
    set t to ""
    set n to name of w
    if n is not missing value then set t to n
    set out to out & tab & (x as text) & tab & (y as text) & tab & (ww as text) & tab & (hh as text) & tab & t
  end try
  return out
end tell`;

export function parseKeyFocus(stdout: string): KeyFocus | null {
  const [pidText, name = '', ...rest] = stdout.replace(/\r?\n$/, '').split('\t');
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const app = { pid, name: name.slice(0, 120) };
  const [x, y, width, height] = rest.slice(0, 4).map((n) => Math.round(Number(n)));
  if (rest.length < 5 || ![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    return { ...app, window: null };
  }
  return { ...app, window: { x, y, width, height, title: rest.slice(4).join('\t').slice(0, 200) } };
}

/** The frontmost app and its focused window. Throws when System Events or Accessibility is not allowed. */
export async function macosKeyFocus(): Promise<KeyFocus | null> {
  const { stdout } = await execFileAsync('osascript', ['-e', KEY_FOCUS_SCRIPT]);
  return parseKeyFocus(String(stdout));
}
