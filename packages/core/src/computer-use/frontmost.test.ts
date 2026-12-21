import { describe, expect, it, vi } from 'vitest';
import {
  COMPUTER_USE_DESCRIPTION,
  parseFrontmostApp,
  parseWindowList,
  performComputerUse,
  type ComputerUseRunner,
  type FrontmostApp,
  type ListedWindow,
} from './computer-use.js';
import type { ComputerUseInput } from './bridge.js';

/** The Dev window (Electron, pid 7) at screen (300, 120). */
const dev: ListedWindow = { id: 91, x: 300, y: 120, width: 800, height: 600, owner: 'Electron', pid: 7 };
const textEdit: ListedWindow = { id: 40, x: 0, y: 0, width: 600, height: 400, owner: 'TextEdit', pid: 50 };

/** `windows` front to back; `app` is the active app that macOS sends keys to. */
function keyRunner(windows: ListedWindow[], app: FrontmostApp | null) {
  const posted: ComputerUseInput[] = [];
  const scripts: string[] = [];
  const fake: ComputerUseRunner = {
    screenshot: vi.fn(),
    captureWindow: vi.fn(),
    scroll: vi.fn(),
    findWindow: vi.fn(async (owner: string) => {
      const win = windows.find((w) => w.owner === owner);
      return win ? { ...win, title: 'Sideboard', pid: win.pid ?? 0 } : null;
    }),
    listWindows: vi.fn(async () => windows),
    frontmostApp: vi.fn(async () => app),
    runAppleScript: vi.fn(async (script: string) => {
      scripts.push(script);
    }),
    postInput: vi.fn(async (event: ComputerUseInput) => {
      posted.push(event);
      return true;
    }),
  };
  return { fake, posted, scripts };
}

function run(fake: ComputerUseRunner, input: Record<string, unknown>) {
  return performComputerUse({ enabled: true, cwd: '/tmp/wt', input, runner: fake });
}

describe('type and key go only to the frontmost app under test', () => {
  it('sends type and key when the target window is the frontmost app\'s front window', async () => {
    const { fake, posted } = keyRunner([dev, textEdit], { pid: 7, name: 'Electron' });
    expect(await run(fake, { action: 'type', text: 'hello' })).toMatchObject({ ok: true });
    expect(await run(fake, { action: 'key', key: 'return', windowId: 91 })).toMatchObject({ ok: true });
    expect(posted).toEqual([
      { type: 'type', text: 'hello' },
      { type: 'key', key: 'return', modifiers: [] },
    ]);
  });

  it('refuses type and key while another app is frontmost, and sends nothing', async () => {
    // A window of another app on top, and that app active: the 2026-12-19 case.
    const { fake, posted, scripts } = keyRunner([textEdit, dev], { pid: 50, name: 'TextEdit' });
    fake.postInput = undefined;
    const typed = await run(fake, { action: 'type', text: 'hello', windowId: 91 });
    const pressed = await run(fake, { action: 'key', key: 'return' });
    const error =
      'was not sent: the Electron window is not frontmost (TextEdit is frontmost), so the keys would go there. Bring the app forward and take a new screenshot.';
    expect(typed).toEqual({ ok: false, error: `type ${error}` });
    expect(pressed).toEqual({ ok: false, error: `key ${error}` });
    expect(posted).toEqual([]);
    expect(scripts).toEqual([]);
  });

  it('refuses when the app is active but the window is not its front window, or is gone', async () => {
    const devTools: ListedWindow = { ...dev, id: 92, owner: 'Electron' };
    const { fake, posted } = keyRunner([devTools, dev], { pid: 7, name: 'Electron' });
    const behind = await run(fake, { action: 'type', text: 'x', windowId: 91 });
    expect(behind).toMatchObject({ ok: false });
    if (!behind.ok) expect(behind.error).toContain('another Electron window is in front of it');
    const gone = await run(fake, { action: 'key', key: 'a', windowId: 1234 });
    expect(gone).toMatchObject({ ok: false, error: expect.stringMatching(/Window 1234 is no longer on screen/) });
    const none = keyRunner([dev], null);
    const noApp = await run(none.fake, { action: 'type', text: 'x' });
    if (!noApp.ok) expect(noApp.error).toContain('no app is frontmost');
    expect(noApp.ok).toBe(false);
    expect([...posted, ...none.posted]).toEqual([]);
  });

  it('refuses without an on-screen window of the app under test', async () => {
    const { fake, posted } = keyRunner([textEdit], { pid: 50, name: 'TextEdit' });
    const result = await run(fake, { action: 'type', text: 'x' });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/No on-screen Electron window/) });
    expect(posted).toEqual([]);
  });

  it('reads the frontmost app and window pids, and says so in the description', () => {
    expect(parseFrontmostApp('{"pid":50,"name":"TextEdit"}\n')).toEqual({ pid: 50, name: 'TextEdit' });
    expect(parseFrontmostApp('')).toBeNull();
    expect(parseFrontmostApp('{"pid":0}')).toBeNull();
    expect(parseFrontmostApp('nope')).toBeNull();
    const list = parseWindowList('[{"id":5,"owner":"TextEdit","pid":50,"x":0,"y":0,"width":10,"height":10}]');
    expect(list[0]?.pid).toBe(50);
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/type and key unless that window is frontmost/);
  });
});
