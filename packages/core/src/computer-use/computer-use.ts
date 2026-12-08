import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  cgScrollWheels,
  fetchComputerUseScreenshot,
  fetchComputerUseWindowScreenshot,
  postComputerUseBridge,
  type ComputerUseInput,
  type ComputerUseWindowTarget,
} from './bridge.js';

const execFileAsync = promisify(execFile);

export const COMPUTER_USE_OFF =
  'Computer use is off. Turn it on in Settings → Advanced.';

export const COMPUTER_USE_DESCRIPTION =
  'Drive this Mac to test an app you started. Off unless Settings → Advanced → Computer use is on. action is screenshot, click, type, key, or scroll. screenshot writes a PNG under the worktree .context/cli/ and returns that path plus point width, height, and scale. Without window it is the main display and can show private windows: never commit it, attach it to a pull request, upload it, or post it as is. With window (an app name, a window-title substring, or front for the frontmost window) it captures only that window and also returns origin, the window\'s top-left in screen points: a click is origin plus PNG pixel divided by scale. No match is an error that lists the visible windows. A window PNG still leaves this Mac only after the person approves that exact image (the repo\'s pr-images skill when it has one). Read the image. x and y are screen points, not PNG pixels: divide a pixel by scale. click and scroll use those points. scroll posts a wheel event at the point (positive dx is right, positive dy is down). type sends text. key is one key (return, tab, escape, arrows, delete, or one character) with optional modifiers command, shift, option, control. Use it to check behavior and visual design (hierarchy, alignment, spacing, type, contrast, fit with the surrounding surface). preview=window means the Electron window, not a browser tab. Clicks, typing, scrolling, and screenshots are posted by Sideboard after macOS allows Sideboard to control this Mac and record the screen. Do not drive an app you did not start for this test.';

export const COMPUTER_USE_WINDOW_PARAM =
  'screenshot only: capture one window, not the display. An app name, a window-title substring, or front for the frontmost window';

const KEY_CODES: Record<string, number> = {
  return: 36,
  enter: 36,
  tab: 48,
  escape: 53,
  esc: 53,
  delete: 51,
  backspace: 51,
  forwarddelete: 117,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
};

const MODIFIERS = new Set(['command', 'cmd', 'shift', 'option', 'alt', 'control', 'ctrl']);

export function macKeyCode(key: string): number | null {
  const code = KEY_CODES[key];
  return code === undefined ? null : code;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type ScreenshotCapture = {
  pixelWidth: number;
  pixelHeight: number;
  /** PNG pixels per screen point (1 on a non-Retina display, 2 on a typical Mac). */
  scale: number;
};

/** One on-screen, normal-layer window from CGWindowList, bounds in screen points. */
export type WindowInfo = ComputerUseWindowTarget & { app: string; title: string };

export type ComputerUseRunner = {
  screenshot: (file: string) => Promise<ScreenshotCapture>;
  /** On-screen windows, front to back. */
  listWindows: () => Promise<WindowInfo[]>;
  /** PNG of only that window (no shadow). Never the full display. */
  screenshotWindow: (file: string, window: WindowInfo) => Promise<ScreenshotCapture>;
  runAppleScript: (script: string) => Promise<void>;
  scroll: (x: number, y: number, dx: number, dy: number) => Promise<void>;
  /**
   * True when Sideboard posted the event. False when that bridge is down,
   * and the osascript / swift path runs instead.
   */
  postInput?: (event: ComputerUseInput) => Promise<boolean>;
};

export type ComputerUseResult =
  | {
      ok: true;
      action: string;
      path?: string;
      width?: number;
      height?: number;
      scale?: number;
      /** Window screenshots: the window's top-left in screen points. */
      origin?: { x: number; y: number };
      window?: { app: string; title: string };
      message: string;
    }
  | { ok: false; error: string };

export function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** One `osascript -e` statement per line. A raw newline is not a legal `-e` script. */
export function typeScripts(text: string): string[] {
  const parts = text.split(/\r\n|\n|\r/);
  const scripts: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]) {
      scripts.push(`tell application "System Events" to keystroke ${appleScriptString(parts[i])}`);
    }
    if (i < parts.length - 1) {
      scripts.push('tell application "System Events" to key code 36');
    }
  }
  return scripts;
}

export function modifierClause(modifiers: string[]): string {
  const downs = modifiers.map((name) => {
    if (name === 'cmd' || name === 'command') return 'command down';
    if (name === 'alt' || name === 'option') return 'option down';
    if (name === 'ctrl' || name === 'control') return 'control down';
    return 'shift down';
  });
  if (!downs.length) return '';
  return ` using {${downs.join(', ')}}`;
}

/**
 * Pixel size and backing scale from a PNG `screencapture` wrote.
 * pHYs in pixels-per-meter becomes scale = dpi / 72. Missing pHYs is scale 1.
 */
export function pngPointSize(bytes: Buffer): ScreenshotCapture {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('screenshot is not a PNG');
  }
  let pixelWidth = 0;
  let pixelHeight = 0;
  let scale = 1;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = offset + 8;
    if (data + length > bytes.length) break;
    if (type === 'IHDR' && length >= 8) {
      pixelWidth = bytes.readUInt32BE(data);
      pixelHeight = bytes.readUInt32BE(data + 4);
    } else if (type === 'pHYs' && length >= 9 && bytes[data + 8] === 1) {
      const ppm = bytes.readUInt32BE(data);
      if (ppm > 0) scale = (ppm * 0.0254) / 72;
    } else if (type === 'IEND') {
      break;
    }
    offset = data + length + 4;
  }
  if (pixelWidth <= 0 || pixelHeight <= 0) throw new Error('screenshot PNG has no size');
  return { pixelWidth, pixelHeight, scale };
}

export function pointGeometry(info: ScreenshotCapture): {
  width: number;
  height: number;
  scale: number;
} {
  const raw = info.scale > 0 && Number.isFinite(info.scale) ? info.scale : 1;
  const scale = Math.round(raw * 100) / 100;
  return {
    width: Math.round(info.pixelWidth / scale),
    height: Math.round(info.pixelHeight / scale),
    scale,
  };
}

/**
 * Point size and scale of a window PNG. Scale is PNG pixels per point of the
 * window bounds, so a click is origin + pixel / scale whatever the capture
 * path wrote into pHYs.
 */
export function windowGeometry(
  info: ScreenshotCapture,
  window: Pick<WindowInfo, 'x' | 'y' | 'width'>,
): { width: number; height: number; scale: number; origin: { x: number; y: number } } {
  const ratio = window.width > 0 ? info.pixelWidth / window.width : info.scale;
  const base = pointGeometry({ ...info, scale: ratio });
  return { ...base, origin: { x: Math.round(window.x), y: Math.round(window.y) } };
}

/** Prints the on-screen layer-0 windows as JSON, front to back. */
export const WINDOW_LIST_SWIFT = `import CoreGraphics
import Foundation
let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
let list = (CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]]) ?? []
var out: [[String: Any]] = []
for w in list {
  let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
  let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
  if layer != 0 || alpha <= 0 { continue }
  guard let id = (w[kCGWindowNumber as String] as? NSNumber)?.intValue,
        let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
  out.append([
    "id": id,
    "app": w[kCGWindowOwnerName as String] as? String ?? "",
    "title": w[kCGWindowName as String] as? String ?? "",
    "x": (b["X"] as? NSNumber)?.doubleValue ?? 0,
    "y": (b["Y"] as? NSNumber)?.doubleValue ?? 0,
    "width": (b["Width"] as? NSNumber)?.doubleValue ?? 0,
    "height": (b["Height"] as? NSNumber)?.doubleValue ?? 0,
  ])
}
let data = try JSONSerialization.data(withJSONObject: out)
print(String(data: data, encoding: .utf8) ?? "[]")
`;

/** Smaller than this in points is a helper surface, not a window to test. */
const MIN_WINDOW_POINTS = 40;

/** CGWindowList JSON from WINDOW_LIST_SWIFT, without slivers. Order is kept. */
export function parseWindowList(json: string): WindowInfo[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('window list was not JSON');
  }
  if (!Array.isArray(raw)) throw new Error('window list was not an array');
  const out: WindowInfo[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    const id = finite(rec.id);
    const x = finite(rec.x);
    const y = finite(rec.y);
    const width = finite(rec.width);
    const height = finite(rec.height);
    if (id === null || x === null || y === null || width === null || height === null) continue;
    if (width < MIN_WINDOW_POINTS || height < MIN_WINDOW_POINTS) continue;
    out.push({
      id: Math.round(id),
      app: typeof rec.app === 'string' ? rec.app : '',
      title: typeof rec.title === 'string' ? rec.title : '',
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
    });
  }
  return out;
}

const LABEL_TITLE = 60;

function windowLabel(window: Pick<WindowInfo, 'app' | 'title'>): string {
  const title =
    window.title.length > LABEL_TITLE ? `${window.title.slice(0, LABEL_TITLE - 1)}…` : window.title;
  if (window.app && title) return `${window.app} — ${title}`;
  return window.app || title || 'untitled window';
}

const LISTED_WINDOWS = 30;

function overlaps(a: WindowInfo, b: WindowInfo): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Windows in front of `target` (front-to-back list) that cover part of it. */
export function windowsCovering(windows: WindowInfo[], target: WindowInfo): WindowInfo[] {
  const index = windows.findIndex((w) => w.id === target.id);
  if (index <= 0) return [];
  return windows.slice(0, index).filter((w) => overlaps(w, target));
}

/**
 * Pick the window to capture: `front` is the frontmost; otherwise an exact app
 * name, then a title substring, then an app substring (case-insensitive),
 * frontmost first. No match is an error naming the visible windows.
 */
export function matchWindow(
  windows: WindowInfo[],
  query: string,
): { ok: true; window: WindowInfo } | { ok: false; error: string } {
  const q = query.trim().toLowerCase();
  const pick =
    q === 'front'
      ? windows[0]
      : (windows.find((w) => w.app.toLowerCase() === q) ??
        windows.find((w) => w.title.toLowerCase().includes(q)) ??
        windows.find((w) => w.app.toLowerCase().includes(q)));
  if (pick) return { ok: true, window: pick };
  const labels = [...new Set(windows.map(windowLabel))];
  const listed = labels.slice(0, LISTED_WINDOWS).join('; ');
  const more = labels.length > LISTED_WINDOWS ? `; and ${labels.length - LISTED_WINDOWS} more` : '';
  const visible = labels.length ? `Visible windows: ${listed}${more}.` : 'No windows are visible.';
  return {
    ok: false,
    error: `No window matches "${query.trim()}". Nothing was captured. ${visible} Pass an app name, a window-title substring, or front.`,
  };
}

/**
 * Positive dx/dy are right/down. CGEvent wheel1 positive scrolls up, so both
 * axes are negated. Integers only — they are interpolated into the script.
 */
export function scrollWheelSwift(x: number, y: number, dx: number, dy: number): string {
  for (const n of [x, y, dx, dy]) {
    if (!Number.isInteger(n)) throw new Error('scroll coordinates must be integers');
  }
  const { wheel1, wheel2 } = cgScrollWheels(dx, dy);
  return `import CoreGraphics
let src = CGEventSource(stateID: .hidSystemState)
let p = CGPoint(x: ${x}, y: ${y})
if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left) {
  move.post(tap: .cghidEventTap)
}
if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: ${wheel1}, wheel2: ${wheel2}, wheel3: 0) {
  ev.location = p
  ev.post(tap: .cghidEventTap)
}
`;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function point(value: number): number | null {
  const n = Math.round(value);
  if (n < -8000 || n > 20000) return null;
  return n;
}

function scrollDelta(value: number): number | null {
  const n = Math.round(value);
  if (n < -4000 || n > 4000) return null;
  return n;
}

function windowScreenshotMessage(
  window: WindowInfo,
  geo: ReturnType<typeof windowGeometry>,
  covering: WindowInfo[],
): string {
  const { origin, scale } = geo;
  const covered = covering.length
    ? ` Another window is in front of part of it (${[...new Set(covering.map((w) => w.app || 'untitled'))].join(', ')}): the PNG still shows this window, but a click there lands on the front window. Bring this window to the front first.`
    : '';
  return `Screenshot saved (only the window ${windowLabel(window)}). Read that PNG. Its top-left is screen point ${origin.x}, ${origin.y}, and scale is ${scale}. To click a PNG pixel (px, py), click x = ${origin.x} + px / ${scale}, y = ${origin.y} + py / ${scale}. Point size is ${geo.width}×${geo.height}.${covered} Judge behavior and visual design: hierarchy, alignment, spacing, type, contrast, and fit with the surrounding surface. This PNG is cropped to that window, but it still leaves this Mac only after the person approves this exact image (follow the repo's pr-images skill, .claude/skills/pr-images/SKILL.md, when it has one). Do not commit it.`;
}

function screenshotFile(cwd: string, now: number): string {
  const root = isAbsolute(cwd) ? cwd : tmpdir();
  const dir = join(root, '.context', 'cli');
  mkdirSync(dir, { recursive: true });
  return join(dir, `computer-use-${now}.png`);
}

async function posted(runner: ComputerUseRunner, event: ComputerUseInput): Promise<boolean> {
  if (!runner.postInput) return false;
  return runner.postInput(event);
}

function screenshotMessage(width: number, height: number, scale: number): string {
  return `Screenshot saved (main display). Read that PNG. x and y are screen points from the top-left of this image, not PNG pixels. Divide a pixel by scale ${scale}. Point size is ${width}×${height}. Judge behavior and visual design: hierarchy, alignment, spacing, type, contrast, and fit with the surrounding surface. This PNG is the full display and can show private windows, so never commit it, attach it to a pull request, upload it, or post it as is.`;
}

export async function performComputerUse(opts: {
  enabled: boolean;
  cwd: string;
  input: unknown;
  runner: ComputerUseRunner;
  now?: number;
}): Promise<ComputerUseResult> {
  if (!opts.enabled) return { ok: false, error: COMPUTER_USE_OFF };
  const rec = asRecord(opts.input);
  const action = typeof rec.action === 'string' ? rec.action : '';
  try {
    if (action === 'screenshot') {
      const query = typeof rec.window === 'string' ? rec.window.trim() : '';
      if (rec.window !== undefined && rec.window !== null && !query) {
        return { ok: false, error: 'window must be an app name, a window-title substring, or front' };
      }
      if (query) {
        const windows = await opts.runner.listWindows();
        const matched = matchWindow(windows, query);
        if (!matched.ok) return { ok: false, error: matched.error };
        const target = matched.window;
        const file = screenshotFile(opts.cwd, opts.now ?? Date.now());
        const geo = windowGeometry(await opts.runner.screenshotWindow(file, target), target);
        return {
          ok: true,
          action,
          path: file,
          width: geo.width,
          height: geo.height,
          scale: geo.scale,
          origin: geo.origin,
          window: { app: target.app, title: target.title },
          message: windowScreenshotMessage(target, geo, windowsCovering(windows, target)),
        };
      }
      const file = screenshotFile(opts.cwd, opts.now ?? Date.now());
      const captured = await opts.runner.screenshot(file);
      const geo = pointGeometry(captured);
      return {
        ok: true,
        action,
        path: file,
        width: geo.width,
        height: geo.height,
        scale: geo.scale,
        message: screenshotMessage(geo.width, geo.height, geo.scale),
      };
    }
    if (action === 'click') {
      const x = finite(rec.x);
      const y = finite(rec.y);
      if (x === null || y === null) return { ok: false, error: 'click requires finite x and y' };
      const px = point(x);
      const py = point(y);
      if (px === null || py === null) return { ok: false, error: 'click point is out of range' };
      if (!(await posted(opts.runner, { type: 'click', x: px, y: py }))) {
        await opts.runner.runAppleScript(
          `tell application "System Events" to click at {${px}, ${py}}`,
        );
      }
      return { ok: true, action, message: `Clicked ${px}, ${py}.` };
    }
    if (action === 'type') {
      const text = typeof rec.text === 'string' ? rec.text : '';
      if (!text) return { ok: false, error: 'type requires text' };
      if (text.length > 2000) return { ok: false, error: 'type text is longer than 2000 characters' };
      if (!(await posted(opts.runner, { type: 'type', text }))) {
        for (const script of typeScripts(text)) {
          await opts.runner.runAppleScript(script);
        }
      }
      return { ok: true, action, message: `Typed ${text.length} characters.` };
    }
    if (action === 'key') {
      const key = typeof rec.key === 'string' ? rec.key.trim().toLowerCase() : '';
      const modifiers = Array.isArray(rec.modifiers)
        ? rec.modifiers.filter((item): item is string => typeof item === 'string')
        : [];
      if (!key) return { ok: false, error: 'key requires key' };
      if (modifiers.some((name) => !MODIFIERS.has(name.toLowerCase()))) {
        return { ok: false, error: 'key modifiers are command, shift, option, and control' };
      }
      const mods = modifiers.map((name) => name.toLowerCase());
      const using = modifierClause(mods);
      const code = macKeyCode(key);
      const script =
        code !== null
          ? `tell application "System Events" to key code ${code}${using}`
          : key.length === 1
            ? `tell application "System Events" to keystroke ${appleScriptString(key)}${using}`
            : '';
      if (!script) return { ok: false, error: `unsupported key ${key}` };
      if (!(await posted(opts.runner, { type: 'key', key, modifiers: mods }))) {
        await opts.runner.runAppleScript(script);
      }
      return { ok: true, action, message: `Pressed ${key}.` };
    }
    if (action === 'scroll') {
      const x = finite(rec.x);
      const y = finite(rec.y);
      if (x === null || y === null) return { ok: false, error: 'scroll requires finite x and y' };
      const px = point(x);
      const py = point(y);
      if (px === null || py === null) return { ok: false, error: 'scroll point is out of range' };
      const dx = finite(rec.dx) ?? 0;
      const dy = finite(rec.dy) ?? 0;
      const sdx = scrollDelta(dx);
      const sdy = scrollDelta(dy);
      if (sdx === null || sdy === null) return { ok: false, error: 'scroll delta is out of range' };
      if (sdx === 0 && sdy === 0) return { ok: false, error: 'scroll requires dx or dy' };
      if (!(await posted(opts.runner, { type: 'scroll', x: px, y: py, dx: sdx, dy: sdy }))) {
        await opts.runner.scroll(px, py, sdx, sdy);
      }
      return {
        ok: true,
        action,
        message: `Scrolled at ${px}, ${py} by ${sdx}, ${sdy}. Positive dx is right, positive dy is down.`,
      };
    }
    return { ok: false, error: 'action must be screenshot, click, type, key, or scroll' };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export function formatComputerUseHint(enabled: boolean): string {
  if (!enabled) {
    return 'Computer use is off (Settings → Advanced). Say the visual pass was not seen.';
  }
  return 'Computer use is on. Screenshot returns scale; x and y are screen points (divide a PNG pixel by scale). Scroll is a wheel event at that point. Screenshot with window captures only that window and returns its origin: a click is origin plus pixel divided by scale.';
}

export const macosComputerUseRunner: ComputerUseRunner = {
  async screenshot(file) {
    const via = await fetchComputerUseScreenshot();
    if (via) {
      writeFileSync(file, via.png);
      const info = pngPointSize(via.png);
      return { ...info, scale: via.scale > 0 ? via.scale : info.scale };
    }
    await execFileAsync('screencapture', ['-x', '-m', file]);
    return pngPointSize(readFileSync(file));
  },
  async listWindows() {
    const { stdout } = await execFileAsync('swift', ['-e', WINDOW_LIST_SWIFT], {
      maxBuffer: 4 * 1024 * 1024,
    });
    return parseWindowList(stdout);
  },
  async screenshotWindow(file, window) {
    const target: ComputerUseWindowTarget = {
      id: window.id,
      x: window.x,
      y: window.y,
      width: window.width,
      height: window.height,
    };
    const via = await fetchComputerUseWindowScreenshot(target);
    if (via) {
      writeFileSync(file, via.png);
      return pngPointSize(via.png);
    }
    // -l is one window by CGWindowID; -o drops the shadow so pixels match the bounds.
    await execFileAsync('screencapture', ['-x', '-o', '-l', String(window.id), file]);
    return pngPointSize(readFileSync(file));
  },
  async runAppleScript(script) {
    await execFileAsync('osascript', ['-e', script]);
  },
  async scroll(x, y, dx, dy) {
    await execFileAsync('swift', ['-e', scrollWheelSwift(x, y, dx, dy)]);
  },
  postInput(event) {
    return postComputerUseBridge(event);
  },
};
