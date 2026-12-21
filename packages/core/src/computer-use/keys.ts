import type { ComputerUseInput } from './bridge.js';
import { targetWindow } from './capture.js';
import type { ComputerUseResult, ComputerUseRunner } from './computer-use.js';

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

export function appleScriptString(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** One `osascript -e` statement per line, with how many characters of the text each sends. */
export function typeSteps(text: string): Array<{ script: string; chars: number }> {
  // Split keeps each line break, so a step's chars add up to text.length.
  const pieces = text.split(/(\r\n|\n|\r)/);
  const steps: Array<{ script: string; chars: number }> = [];
  pieces.forEach((piece, i) => {
    if (i % 2 === 1) {
      steps.push({ script: 'tell application "System Events" to key code 36', chars: piece.length });
    } else if (piece) {
      steps.push({
        script: `tell application "System Events" to keystroke ${appleScriptString(piece)}`,
        chars: piece.length,
      });
    }
  });
  return steps;
}

/** One `osascript -e` statement per line. A raw newline is not a legal `-e` script. */
export function typeScripts(text: string): string[] {
  return typeSteps(text).map((step) => step.script);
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

export async function posted(runner: ComputerUseRunner, event: ComputerUseInput): Promise<boolean> {
  if (!runner.postInput) return false;
  return runner.postInput(event);
}

type KeyTarget = { id: number; owner: string };

const near = (a: number, b: number) => Math.abs(a - b) <= 1;

/**
 * Why keys sent now would not reach the target window, or null when they
 * would. Keys go to the frontmost app's focused window, so the target must be
 * that app's front window and the window Accessibility reports as focused
 * (same bounds, and the same title when both have one). Read fresh on every
 * call: run it right before each dispatch.
 */
async function notFocused(target: KeyTarget, runner: ComputerUseRunner): Promise<string | null> {
  const { id, owner } = target;
  const [windows, focus] = await Promise.all([
    runner.listWindows(),
    runner.keyFocus().catch((err: unknown) => (err instanceof Error ? err : new Error(String(err)))),
  ]);
  const win = windows.find((w) => w.id === id);
  if (!win) return `the ${owner} window is no longer on screen`;
  if (focus instanceof Error) {
    return `Sideboard could not read the focused window (allow it Accessibility and control of System Events): ${focus.message.trim().slice(0, 160)}`;
  }
  if (!focus) return `the ${owner} window is not frontmost (no app is frontmost)`;
  if (focus.pid !== win.pid) return `the ${owner} window is not frontmost (${focus.name || 'another app'} is frontmost)`;
  if (windows.find((w) => w.pid === focus.pid)?.id !== id) {
    return `the ${owner} window is not frontmost (another ${owner} window is in front of it)`;
  }
  const f = focus.window;
  if (!f) return `the ${owner} window is not confirmed as focused (Accessibility reports no focused window)`;
  const sameBounds = near(f.x, win.x) && near(f.y, win.y) && near(f.width, win.width) && near(f.height, win.height);
  const sameTitle = !f.title || !win.title || f.title === win.title;
  if (!sameBounds || !sameTitle) {
    return `the ${owner} window is not the focused window (${owner}'s focused window is "${f.title || 'untitled'}" at ${f.x}, ${f.y})`;
  }
  return null;
}

function notSent(verb: 'type' | 'key', why: string): ComputerUseResult {
  return {
    ok: false,
    error: `${verb} was not sent: ${why}, so the keys could land elsewhere. Bring the app forward and take a new screenshot.`,
  };
}

/** The target window, or the error to return. Resolved once: re-checks follow that window id. */
async function keyTarget(
  rec: Record<string, unknown>,
  runner: ComputerUseRunner,
): Promise<KeyTarget | { error: string }> {
  const target = await targetWindow(rec, runner);
  if ('error' in target) return target;
  return { id: target.win.id, owner: target.owner };
}

/** `computer_use` type: focus is checked before the bridge post and before every fallback line. */
export async function performType(
  rec: Record<string, unknown>,
  runner: ComputerUseRunner,
): Promise<ComputerUseResult> {
  const text = typeof rec.text === 'string' ? rec.text : '';
  if (!text) return { ok: false, error: 'type requires text' };
  if (text.length > 2000) return { ok: false, error: 'type text is longer than 2000 characters' };
  const target = await keyTarget(rec, runner);
  if ('error' in target) return { ok: false, error: target.error };
  const first = await notFocused(target, runner);
  if (first) return notSent('type', first);
  if (!(await posted(runner, { type: 'type', text }))) {
    let sent = 0;
    for (const step of typeSteps(text)) {
      // The bridge call, or the line before, can take long enough for focus to move.
      const why = await notFocused(target, runner);
      if (why && !sent) return notSent('type', why);
      if (why) {
        return {
          ok: false,
          error: `type stopped after ${sent} of ${text.length} characters: ${why}. The rest was not sent. Bring the app forward, take a new screenshot, and type only the rest.`,
        };
      }
      await runner.runAppleScript(step.script);
      sent += step.chars;
    }
  }
  return { ok: true, action: 'type', message: `Typed ${text.length} characters.` };
}

/** `computer_use` key: focus is checked before the bridge post and again before the fallback. */
export async function performKey(
  rec: Record<string, unknown>,
  runner: ComputerUseRunner,
): Promise<ComputerUseResult> {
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
  const target = await keyTarget(rec, runner);
  if ('error' in target) return { ok: false, error: target.error };
  const first = await notFocused(target, runner);
  if (first) return notSent('key', first);
  if (!(await posted(runner, { type: 'key', key, modifiers: mods }))) {
    const why = await notFocused(target, runner);
    if (why) return notSent('key', why);
    await runner.runAppleScript(script);
  }
  return { ok: true, action: 'key', message: `Pressed ${key}.` };
}
