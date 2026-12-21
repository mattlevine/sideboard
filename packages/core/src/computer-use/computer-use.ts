import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  cgScrollWheels,
  fetchComputerUseScreenshot,
  fetchComputerUseWindow,
  postComputerUseBridge,
  type ComputerUseInput,
  type ComputerUseWindow,
} from './bridge.js';
import {
  findOwnerWindow,
  macosFindWindow,
  otherWorktreeNote,
  performCapture,
  targetWindow,
  type FoundWindow,
} from './capture.js';
import { performKey, performType, posted } from './keys.js';
import {
  macosKeyFocus,
  macosListWindows,
  topWindowAt,
  type KeyFocus,
  type ListedWindow,
} from './window-list.js';
import type { EvidenceSide } from './evidence.js';
import { windowCaptureError } from './window-capture.js';
import { pngPointSize, pointGeometry, type ScreenshotCapture } from './png.js';

export {
  COMPUTER_USE_FIELDS,
  COMPUTER_USE_ZOD,
  parseFoundWindow,
  type FoundWindow,
} from './capture.js';
export { pngPointSize, pointGeometry, type ScreenshotCapture } from './png.js';
export {
  parseDisplayState,
  windowCaptureError,
  windowCaptureMessage,
  type DisplayState,
} from './window-capture.js';
export {
  parseKeyFocus,
  parseWindowList,
  topWindowAt,
  type KeyFocus,
  type ListedWindow,
} from './window-list.js';
export { appleScriptString, macKeyCode, modifierClause, typeScripts, typeSteps } from './keys.js';

const execFileAsync = promisify(execFile);

export const COMPUTER_USE_OFF =
  'Computer use is off. Turn it on in Settings → Advanced.';

export const COMPUTER_USE_ACTIONS = ['screenshot', 'capture', 'click', 'type', 'key', 'scroll'] as const;

/** `screenshot, capture, click, type, key, or scroll`. */
export const COMPUTER_USE_ACTIONS_TEXT = `${COMPUTER_USE_ACTIONS.slice(0, -1).join(', ')}, or ${COMPUTER_USE_ACTIONS.at(-1)}`;

export const COMPUTER_USE_DESCRIPTION =
  'Drive this Mac to test an app you started (Settings → Advanced → Computer use). screenshot writes a PNG of only the frontmost window of the app under test to .context/cli/ and returns its path, point size, and scale. full: true is the whole display and can show private windows, so that image never leaves the Mac. On a UI change, capture evidence before once the app shows the surface, before you edit it, and capture evidence after once the change is built and exercised; the person sees each pair in the Proof tab. click and scroll take window points (pixel ÷ scale); Sideboard refuses a point outside that window or covered by another, and type and key unless that window has keyboard focus. key is one key: return, tab, escape, arrows, delete, or one character.';

export type ComputerUseRunner = {
  screenshot: (file: string) => Promise<ScreenshotCapture>;
  /** Frontmost on-screen window of this process name, or null. appPath adds the owning executable. */
  findWindow: (owner: string, opts?: { appPath?: boolean }) => Promise<FoundWindow | null>;
  /** On-screen layer-0 windows, front to back, to check what is on top at a click point. */
  listWindows: () => Promise<ListedWindow[]>;
  /** The frontmost app and its focused window (Accessibility), where type and key land. */
  keyFocus: () => Promise<KeyFocus | null>;
  /** Write a PNG of only that window. */
  captureWindow: (win: ComputerUseWindow, file: string) => Promise<ScreenshotCapture>;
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
      evidence?: EvidenceSide;
      label?: string;
      /** capture: the window's title, so a capture of the wrong window is noticeable. */
      windowTitle?: string;
      /** capture after: the before's point size, when it differs from this capture. */
      beforeSize?: { width: number; height: number };
      /** screenshot: the window's CGWindowID, which click and scroll accept to target it. */
      windowId?: number;
      /** screenshot: the window's top-left in screen points, which click and scroll add. */
      origin?: { x: number; y: number };
      /** screenshot: true for the whole display. */
      full?: boolean;
      width?: number;
      height?: number;
      scale?: number;
      message: string;
    }
  | { ok: false; error: string };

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

function screenshotFile(cwd: string, now: number): string {
  const root = isAbsolute(cwd) ? cwd : tmpdir();
  const dir = join(root, '.context', 'cli');
  mkdirSync(dir, { recursive: true });
  return join(dir, `computer-use-${now}.png`);
}

const JUDGE_DESIGN =
  'Judge behavior and visual design: hierarchy, alignment, spacing, type, contrast, and fit with the surrounding surface.';

type Geometry = { width: number; height: number; scale: number };

function screenshotMessage(
  owner: string,
  win: FoundWindow,
  { width, height, scale }: Geometry,
  note: string | undefined,
): string {
  return [
    `Saved only the ${owner} window "${win.title || 'untitled'}" (${width}×${height} pt).`,
    note,
    `Read that PNG. For click and scroll, x and y are points from the top-left of this image, not PNG pixels: divide a pixel by scale ${scale}. Pass windowId ${win.id}. Sideboard adds the window's screen origin (now ${win.x}, ${win.y}) and refuses a point outside that window or covered by another window. ${JUDGE_DESIGN}`,
  ]
    .filter(Boolean)
    .join(' ');
}

function fullScreenshotMessage({ width, height, scale }: Geometry): string {
  return `Screenshot saved (main display, full: true). Read that PNG. x and y are screen points from the top-left of this image, not PNG pixels. Divide a pixel by scale ${scale}. Point size is ${width}×${height}. Pass full: true to click and scroll from this image. ${JUDGE_DESIGN} This PNG is the full display and can show private windows, so never commit it, attach it to a pull request, upload it, or post it as is. Without full, screenshot saves only the app window.`;
}

/**
 * Screen point for click or scroll. Default: x and y are points in the window
 * screenshot (windowId, or the frontmost window of `window`), so the window's
 * current origin is added. A point outside that window, or where another
 * window is on top, is refused: screencapture -l draws a covered window
 * cleanly, so the image alone does not show what a click would hit.
 * full: true takes screen points as is.
 */
async function screenPoint(
  rec: Record<string, unknown>,
  runner: ComputerUseRunner,
  verb: 'click' | 'scroll',
): Promise<{ x: number; y: number; where: string } | { error: string }> {
  const x = finite(rec.x);
  const y = finite(rec.y);
  if (x === null || y === null) return { error: `${verb} requires finite x and y` };
  if (rec.full === true) {
    const px = point(x);
    const py = point(y);
    if (px === null || py === null) return { error: `${verb} point is out of range` };
    return { x: px, y: py, where: `${px}, ${py}` };
  }
  const target = await targetWindow(rec, runner);
  if ('error' in target) return target;
  const { win, owner, windows } = target;
  if (x < 0 || y < 0 || x >= win.width || y >= win.height) {
    return {
      error: `${verb} point ${x}, ${y} is outside the ${owner} window (${win.width}×${win.height} pt). x and y are points from the top-left of the window screenshot, not PNG pixels.`,
    };
  }
  const px = point(win.x + x);
  const py = point(win.y + y);
  if (px === null || py === null) return { error: `${verb} point is out of range` };
  const inWindow = `${Math.round(x)}, ${Math.round(y)} in the ${owner} window`;
  const top = topWindowAt(windows, px, py);
  if (top?.id !== win.id) {
    const cover = top ? `covered by ${top.owner || 'another window'}` : 'not on screen';
    return { error: `${verb} point ${inWindow} is ${cover}; bring the app forward and take a new screenshot.` };
  }
  return { x: px, y: py, where: `${inWindow} (screen ${px}, ${py})` };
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
      // Only full: true takes the display. A missing window never falls back to it.
      const found = rec.full === true ? null : await findOwnerWindow(rec, opts.runner, true);
      if (found && 'error' in found) {
        return { ok: false, error: `${found.error} screenshot does not fall back to the full display.` };
      }
      const file = screenshotFile(opts.cwd, opts.now ?? Date.now());
      const geo = pointGeometry(
        await (found ? opts.runner.captureWindow(found.win, file) : opts.runner.screenshot(file)),
      );
      return {
        ok: true,
        action,
        path: file,
        ...(found
          ? { windowId: found.win.id, windowTitle: found.win.title, origin: { x: found.win.x, y: found.win.y } }
          : { full: true }),
        ...geo,
        message: found
          ? screenshotMessage(found.owner, found.win, geo, otherWorktreeNote(found.owner, found.win, opts.cwd))
          : fullScreenshotMessage(geo),
      };
    }
    if (action === 'capture') return await performCapture({ ...opts, input: rec });
    if (action === 'click') {
      const at = await screenPoint(rec, opts.runner, 'click');
      if ('error' in at) return { ok: false, error: at.error };
      if (!(await posted(opts.runner, { type: 'click', x: at.x, y: at.y }))) {
        await opts.runner.runAppleScript(
          `tell application "System Events" to click at {${at.x}, ${at.y}}`,
        );
      }
      return { ok: true, action, message: `Clicked ${at.where}.` };
    }
    if (action === 'type') return await performType(rec, opts.runner);
    if (action === 'key') return await performKey(rec, opts.runner);
    if (action === 'scroll') {
      const dx = finite(rec.dx) ?? 0;
      const dy = finite(rec.dy) ?? 0;
      const sdx = scrollDelta(dx);
      const sdy = scrollDelta(dy);
      if (sdx === null || sdy === null) return { ok: false, error: 'scroll delta is out of range' };
      if (sdx === 0 && sdy === 0) return { ok: false, error: 'scroll requires dx or dy' };
      const at = await screenPoint(rec, opts.runner, 'scroll');
      if ('error' in at) return { ok: false, error: at.error };
      if (!(await posted(opts.runner, { type: 'scroll', x: at.x, y: at.y, dx: sdx, dy: sdy }))) {
        await opts.runner.scroll(at.x, at.y, sdx, sdy);
      }
      return {
        ok: true,
        action,
        message: `Scrolled at ${at.where} by ${sdx}, ${sdy}. Positive dx is right, positive dy is down.`,
      };
    }
    return { ok: false, error: `action must be ${COMPUTER_USE_ACTIONS_TEXT}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export function formatComputerUseHint(enabled: boolean): string {
  if (!enabled) {
    return 'Computer use is off (Settings → Advanced). Say the visual pass was not seen.';
  }
  return 'Computer use is on. screenshot is the app window and returns scale. click and scroll x and y are points in that image (divide a PNG pixel by scale). Scroll is a wheel event at that point.';
}

/** Write the desktop app's PNG, or fall back to `screencapture <args> <file>`. */
async function savePng(
  file: string,
  via: { png: Buffer; scale: number } | null,
  screencaptureArgs: string[],
): Promise<ScreenshotCapture> {
  if (via) {
    writeFileSync(file, via.png);
    return { ...pngPointSize(via.png), scale: via.scale };
  }
  await execFileAsync('screencapture', [...screencaptureArgs, file]);
  return pngPointSize(readFileSync(file));
}

export const macosComputerUseRunner: ComputerUseRunner = {
  async screenshot(file) {
    return savePng(file, await fetchComputerUseScreenshot(), ['-x', '-m']);
  },
  findWindow: macosFindWindow,
  listWindows: macosListWindows,
  keyFocus: macosKeyFocus,
  async captureWindow(win, file) {
    const { id, x, y, width, height } = win;
    try {
      const via = await fetchComputerUseWindow({ id, x, y, width, height });
      // -o drops the window shadow. -l is only that window, even when another covers it.
      return await savePng(file, via, ['-x', '-o', '-l', String(id)]);
    } catch (err) {
      throw await windowCaptureError(id, err);
    }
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
