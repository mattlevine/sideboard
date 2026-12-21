import { describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_DESCRIPTION,
  parseKeyFocus,
  parseWindowList,
  performComputerUse,
  typeSteps,
  type ComputerUseRunner,
  type KeyFocus,
  type ListedWindow,
} from './computer-use.js';
import type { ComputerUseInput } from './bridge.js';

/** The Dev window (Electron, pid 7) at screen (300, 120). */
const dev: ListedWindow = { id: 91, x: 300, y: 120, width: 800, height: 600, owner: 'Electron', pid: 7, title: 'Sideboard' };
const textEdit: ListedWindow = { id: 40, x: 0, y: 0, width: 600, height: 400, owner: 'TextEdit', pid: 50, title: 'Untitled' };

const focusOn = (win: ListedWindow): KeyFocus => ({
  pid: win.pid!,
  name: win.owner,
  window: { x: win.x, y: win.y, width: win.width, height: win.height, title: win.title ?? '' },
});
const devFocus = focusOn(dev);
const textEditFocus = focusOn(textEdit);

/** `state.windows` front to back and `state.focus` (where keys land) can change mid-call. */
function keyRunner(windows: ListedWindow[], focus: KeyFocus | null | Error, bridge = true) {
  const state = { windows, focus };
  const posted: ComputerUseInput[] = [];
  const scripts: string[] = [];
  const fake: ComputerUseRunner = {
    screenshot: vi.fn(),
    captureWindow: vi.fn(),
    scroll: vi.fn(),
    findWindow: vi.fn(async (owner: string) => {
      const win = state.windows.find((w) => w.owner === owner);
      return win ? { ...win, title: win.title ?? '', pid: win.pid ?? 0 } : null;
    }),
    listWindows: vi.fn(async () => state.windows),
    keyFocus: vi.fn(async () => {
      if (state.focus instanceof Error) throw state.focus;
      return state.focus;
    }),
    runAppleScript: vi.fn(async (script: string) => {
      scripts.push(script);
    }),
    postInput: vi.fn(async (event: ComputerUseInput) => {
      posted.push(event);
      return bridge;
    }),
  };
  return { fake, posted, scripts, state };
}

/** TextEdit comes forward and takes keyboard focus. */
function textEditForward(state: { windows: ListedWindow[]; focus: KeyFocus | null | Error }) {
  state.windows = [textEdit, dev];
  state.focus = textEditFocus;
}

function run(fake: ComputerUseRunner, input: Record<string, unknown>) {
  return performComputerUse({ enabled: true, cwd: '/tmp/wt', input, runner: fake });
}

describe('type and key go only to the focused window of the app under test', () => {
  it('sends type and key when the target window has keyboard focus', async () => {
    const { fake, posted } = keyRunner([dev, textEdit], devFocus);
    expect(await run(fake, { action: 'type', text: 'hello' })).toMatchObject({ ok: true });
    expect(await run(fake, { action: 'key', key: 'return', windowId: 91 })).toMatchObject({ ok: true });
    expect(posted).toEqual([
      { type: 'type', text: 'hello' },
      { type: 'key', key: 'return', modifiers: [] },
    ]);
  });

  it('refuses type and key while another app is frontmost, and sends nothing', async () => {
    // A window of another app on top, and that app active: the 2026-12-19 case.
    const { fake, posted, scripts } = keyRunner([textEdit, dev], textEditFocus, false);
    const typed = await run(fake, { action: 'type', text: 'hello', windowId: 91 });
    const pressed = await run(fake, { action: 'key', key: 'return' });
    const error =
      'was not sent: the Electron window is not frontmost (TextEdit is frontmost), so the keys could land elsewhere. Bring the app forward and take a new screenshot.';
    expect(typed).toEqual({ ok: false, error: `type ${error}` });
    expect(pressed).toEqual({ ok: false, error: `key ${error}` });
    expect(posted).toEqual([]);
    expect(scripts).toEqual([]);
  });

  it('refuses when the app is active but the window is not its front window, or is gone', async () => {
    const devTools: ListedWindow = { ...dev, id: 92, title: 'DevTools' };
    const { fake, posted } = keyRunner([devTools, dev], devFocus);
    const behind = await run(fake, { action: 'type', text: 'x', windowId: 91 });
    expect(behind.ok || behind.error).toContain('another Electron window is in front of it');
    const gone = await run(fake, { action: 'key', key: 'a', windowId: 1234 });
    expect(gone).toMatchObject({ ok: false, error: expect.stringMatching(/Window 1234 is no longer on screen/) });
    const none = keyRunner([dev], null);
    const noApp = await run(none.fake, { action: 'type', text: 'x' });
    expect(noApp.ok || noApp.error).toContain('no app is frontmost');
    expect([...posted, ...none.posted]).toEqual([]);
  });

  it('refuses unless Accessibility reports the target as the focused window', async () => {
    // In front, but keyboard focus is in another window of the app (a sheet, a panel, a second window).
    const elsewhere = { ...devFocus, window: { x: 700, y: 300, width: 400, height: 200, title: 'Settings' } };
    const cases: Array<[KeyFocus | Error, string]> = [
      [elsewhere, 'the Electron window is not the focused window (Electron\'s focused window is "Settings" at 700, 300)'],
      [{ ...devFocus, window: { ...devFocus.window!, title: 'Other' } }, 'is not the focused window'],
      [{ ...devFocus, window: null }, 'is not confirmed as focused (Accessibility reports no focused window)'],
      [new Error('System Events got an error: osascript is not allowed assistive access.'), 'Sideboard could not read the focused window (allow it Accessibility and control of System Events): System Events got an error'],
    ];
    for (const [focus, why] of cases) {
      const { fake, posted, scripts } = keyRunner([dev], focus);
      for (const input of [{ action: 'type', text: 'x' }, { action: 'key', key: 'return' }]) {
        const result = await run(fake, input);
        expect(result.ok || result.error).toContain(why);
      }
      expect([...posted, ...scripts]).toEqual([]);
    }
    // A window without an Accessibility title still matches by bounds.
    const untitled = keyRunner([dev], { ...devFocus, window: { ...devFocus.window!, title: '' } });
    expect(await run(untitled.fake, { action: 'key', key: 'a' })).toMatchObject({ ok: true });
  });

  it('re-checks focus before the fallback when it moved during the bridge request', async () => {
    const { fake, state, scripts } = keyRunner([dev], devFocus);
    fake.postInput = vi.fn(async () => {
      textEditForward(state);
      return false;
    });
    const typed = await run(fake, { action: 'type', text: 'hello' });
    expect(typed.ok || typed.error).toBe(
      'type was not sent: the Electron window is not frontmost (TextEdit is frontmost), so the keys could land elsewhere. Bring the app forward and take a new screenshot.',
    );
    state.windows = [dev];
    state.focus = devFocus;
    const pressed = await run(fake, { action: 'key', key: 'return' });
    expect(pressed.ok || pressed.error).toMatch(/^key was not sent: .*TextEdit is frontmost/);
    expect(scripts).toEqual([]);
  });

  it('stops a multi-line fallback when focus moves between lines, and says how much was typed', async () => {
    // The reviewer's case: line 1 reached Electron, then Return and line 2 went to TextEdit.
    const { fake, state, scripts } = keyRunner([dev], devFocus, false);
    fake.runAppleScript = vi.fn(async (script: string) => {
      scripts.push(script);
      textEditForward(state);
    });
    const result = await run(fake, { action: 'type', text: 'line1\nline2' });
    expect(result).toEqual({
      ok: false,
      error:
        'type stopped after 5 of 11 characters: the Electron window is not frontmost (TextEdit is frontmost). The rest was not sent. Bring the app forward, take a new screenshot, and type only the rest.',
    });
    expect(scripts).toEqual([typeSteps('line1')[0]!.script]);
    // With focus held, every line and Return go through, checked before each.
    const held = keyRunner([dev], devFocus, false);
    expect(await run(held.fake, { action: 'type', text: 'a\r\nb' })).toMatchObject({ ok: true });
    expect(held.scripts).toHaveLength(3);
    expect(typeSteps('a\r\nb').map((s) => s.chars)).toEqual([1, 2, 1]);
    expect(held.fake.keyFocus).toHaveBeenCalledTimes(4);
  });

  it('refuses without an on-screen window of the app under test', async () => {
    const { fake, posted } = keyRunner([textEdit], textEditFocus);
    const result = await run(fake, { action: 'type', text: 'x' });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/No on-screen Electron window/) });
    expect(posted).toEqual([]);
  });

  it('parses the focused window, window pids and titles, and says so in the description', () => {
    expect(parseKeyFocus('3294\tElectron\t224\t83\t1280\t840\tSide\tboard\n')).toEqual({
      pid: 3294,
      name: 'Electron',
      window: { x: 224, y: 83, width: 1280, height: 840, title: 'Side\tboard' },
    });
    expect(parseKeyFocus('3294\tElectron\t224\t83\t1280\t840\t\n')?.window?.title).toBe('');
    expect(parseKeyFocus('50\tTextEdit\n')).toEqual({ pid: 50, name: 'TextEdit', window: null });
    expect(parseKeyFocus('')).toBeNull();
    const list = parseWindowList('[{"id":5,"owner":"TextEdit","pid":50,"title":"Untitled","x":0,"y":0,"width":10,"height":10}]');
    expect(list[0]).toMatchObject({ pid: 50, title: 'Untitled' });
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/type and key unless that window has keyboard focus/);
  });
});
