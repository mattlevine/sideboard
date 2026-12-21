import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { macosListWindows, type ListedWindow } from './window-list.js';

const execFileAsync = promisify(execFile);

/** What `screencapture -l` prints when macOS gives it no image of the window. */
const NO_IMAGE = /could not create image from window/i;

export type DisplayState = { asleep: boolean; locked: boolean };

/**
 * JXA: whether the main display is asleep or inactive (lid closed, display
 * off) and whether the session's screen is locked. Neither needs screen
 * recording permission.
 */
const DISPLAY_STATE_JXA = `ObjC.import('CoreGraphics');
ObjC.import('Foundation');
function run() {
  const main = $.CGMainDisplayID();
  const session = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());
  const lock = session.objectForKey('CGSSessionScreenIsLocked');
  return JSON.stringify({ asleep: !!$.CGDisplayIsAsleep(main) || !$.CGDisplayIsActive(main), locked: lock.isNil() ? false : !!ObjC.unwrap(lock) });
}`;

export function parseDisplayState(stdout: string): DisplayState | null {
  try {
    const raw = JSON.parse(stdout.trim()) as Record<string, unknown>;
    return { asleep: raw.asleep === true, locked: raw.locked === true };
  } catch {
    return null;
  }
}

export async function macosDisplayState(): Promise<DisplayState | null> {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', DISPLAY_STATE_JXA]);
  return parseDisplayState(String(stdout));
}

/**
 * The error to return when macOS made no image of window `id`. On
 * 2026-12-15 and 2026-12-19 every case was a Mac whose lid was closed or
 * display off, with the window still listed on screen: nothing is drawn, so
 * no code path can capture it. Only waking the Mac fixes it.
 */
export function windowCaptureMessage(
  id: number,
  display: DisplayState | null,
  windows: ListedWindow[] | null,
): string {
  const head = `Could not capture window ${id}:`;
  if (display?.asleep || display?.locked) {
    return `${head} this Mac's display is ${display.locked ? 'locked' : 'off (lid closed or asleep)'}, so macOS draws no window to capture. Retrying will not help. Ask the person to wake and unlock the Mac, then take a new screenshot. Until then, say the visual pass was not seen.`;
  }
  if (windows && !windows.some((w) => w.id === id)) {
    return `${head} it closed or left the screen. Bring the app's window forward and take a new screenshot.`;
  }
  return `${head} macOS returned no image ("could not create image from window"). That happens when the display is off or locked, or the window is minimized or on another Space. Wake and unlock the Mac, bring the window forward, and take a new screenshot. If it still fails, say the visual pass was not seen.`;
}

/**
 * `err` as is, unless it is macOS's "could not create image from window"
 * (from the desktop bridge or the `screencapture -l` fallback): then an error
 * that says why and what to do.
 */
export async function windowCaptureError(
  id: number,
  err: unknown,
  probe: {
    displayState: () => Promise<DisplayState | null>;
    listWindows: () => Promise<ListedWindow[]>;
  } = { displayState: macosDisplayState, listWindows: macosListWindows },
): Promise<unknown> {
  const text = err instanceof Error ? `${err.message} ${String((err as { stderr?: unknown }).stderr ?? '')}` : String(err);
  if (!NO_IMAGE.test(text)) return err;
  const [display, windows] = await Promise.all([
    probe.displayState().catch(() => null),
    probe.listWindows().catch(() => null),
  ]);
  return new Error(windowCaptureMessage(id, display, windows));
}
