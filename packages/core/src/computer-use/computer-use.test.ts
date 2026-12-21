import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { listEvidencePairs } from './evidence.js';
import { visibleChange } from './png.js';
import {
  appleScriptString,
  COMPUTER_USE_DESCRIPTION,
  parseFoundWindow,
  parseWindowList,
  performComputerUse,
  topWindowAt,
  typeScripts,
  pngPointSize,
  pointGeometry,
  scrollWheelSwift,
  type ComputerUseRunner,
  type FoundWindow,
  type ListedWindow,
  type ScreenshotCapture,
} from './computer-use.js';

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}

function png(opts: { width: number; height: number; ppm?: number }): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr[8] = 8;
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
  ];
  if (opts.ppm !== undefined) {
    const phys = Buffer.alloc(9);
    phys.writeUInt32BE(opts.ppm, 0);
    phys.writeUInt32BE(opts.ppm, 4);
    phys[8] = 1;
    parts.push(chunk('pHYs', phys));
  }
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

type Block = { x: number; y: number; w: number; h: number };

/** A real 2× RGBA PNG: dark grey, with `block` painted blue. Decodable, so captures can be compared. */
function pixelPng(width: number, height: number, ppm: number, block: Block | null): Buffer {
  const row = (y: number) => {
    const line = Buffer.alloc(width * 4 + 1);
    for (let x = 0; x < width; x++) {
      const inBlock = block && x >= block.x && x < block.x + block.w && y >= block.y && y < block.y + block.h;
      line.set(inBlock ? [0, 120, 255, 255] : [30, 30, 30, 255], 1 + x * 4);
    }
    return line;
  };
  const plain = row(-1);
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) rows.push(block && y >= block.y && y < block.y + block.h ? row(y) : plain);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const phys = Buffer.alloc(9);
  phys.writeUInt32BE(ppm, 0);
  phys.writeUInt32BE(ppm, 4);
  phys[8] = 1;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('pHYs', phys),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function runner(): ComputerUseRunner & {
  scripts: string[];
  shots: string[];
  scrolls: Array<[number, number, number, number]>;
} {
  const scripts: string[] = [];
  const shots: string[] = [];
  const scrolls: Array<[number, number, number, number]> = [];
  const capture: ScreenshotCapture = { pixelWidth: 200, pixelHeight: 100, scale: 2 };
  return {
    scripts,
    shots,
    scrolls,
    screenshot: vi.fn(async (file: string) => {
      shots.push(file);
      return capture;
    }),
    runAppleScript: vi.fn(async (script: string) => {
      scripts.push(script);
    }),
    scroll: vi.fn(async (x: number, y: number, dx: number, dy: number) => {
      scrolls.push([x, y, dx, dy]);
    }),
    findWindow: vi.fn(async () => null),
    listWindows: vi.fn(async (): Promise<ListedWindow[]> => []),
    keyFocus: vi.fn(async () => ({ pid: 7, name: 'Electron', window: { x: 0, y: 0, width: 800, height: 600, title: 'Sideboard' } })),
    captureWindow: vi.fn(async () => capture),
  };
}

/** An Electron window (pid 7, the frontmost app) in front, so type and key are sent. */
function withFrontWindow<T extends ComputerUseRunner>(fake: T): T {
  const front = { id: 91, x: 0, y: 0, width: 800, height: 600 };
  fake.findWindow = vi.fn(async () => ({ ...front, title: 'Sideboard', pid: 7 }));
  fake.listWindows = vi.fn(async () => [{ ...front, owner: 'Electron', pid: 7 }]);
  return fake;
}

describe('pngPointSize', () => {
  it('turns a 2× pHYs PNG into point size', () => {
    const ppm = Math.round(144 / 0.0254);
    const info = pngPointSize(png({ width: 3456, height: 2234, ppm }));
    expect(pointGeometry(info)).toEqual({ width: 1728, height: 1117, scale: 2 });
  });

  it('treats a PNG without pHYs as scale 1', () => {
    const info = pngPointSize(png({ width: 800, height: 600 }));
    expect(pointGeometry(info)).toEqual({ width: 800, height: 600, scale: 1 });
  });
});

describe('performComputerUse', () => {
  it('refuses when the Advanced setting is off and does not touch the screen', async () => {
    const fake = runner();
    const result = await performComputerUse({
      enabled: false,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 1, y: 2 },
      runner: fake,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Settings → Advanced/);
    expect(fake.scripts).toEqual([]);
    expect(fake.shots).toEqual([]);
    expect(fake.scrolls).toEqual([]);
  });

  it('full: true is the whole display, with point size, scale, and the private-window warning', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'screenshot', full: true },
      runner: fake,
      now: 42,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.path).toBe(join(cwd, '.context', 'cli', 'computer-use-42.png'));
      expect(result.width).toBe(100);
      expect(result.height).toBe(50);
      expect(result.scale).toBe(2);
      expect(result.message).toMatch(/scale 2/);
      expect(result.message).toMatch(/screen points/);
      expect(result.message).toMatch(/full display and can show private windows/);
      expect(result.message).toMatch(/never commit it, attach it to a pull request, upload it, or post it as is/);
      expect(result.message).not.toMatch(/worktree instructions/);
      expect(result.message).toMatch(/Pass full: true to click and scroll from this image/);
      expect(result.full).toBe(true);
    }
    expect(fake.shots).toEqual([join(cwd, '.context', 'cli', 'computer-use-42.png')]);
    expect(fake.findWindow).not.toHaveBeenCalled();
    expect(fake.captureWindow).not.toHaveBeenCalled();
  });

  it('skips osascript when Sideboard posts the click', async () => {
    const fake = runner();
    const posted: unknown[] = [];
    fake.postInput = async (event) => {
      posted.push(event);
      return true;
    };
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 10.2, y: 20.8, full: true },
      runner: fake,
    });
    expect(result.ok).toBe(true);
    expect(posted).toEqual([{ type: 'click', x: 10, y: 21 }]);
    expect(fake.scripts).toEqual([]);
  });

  it('clicks with integer screen points', async () => {
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 10.2, y: 20.8, full: true },
      runner: fake,
    });
    expect(result.ok).toBe(true);
    expect(fake.scripts).toEqual(['tell application "System Events" to click at {10, 21}']);
  });

  it('scrolls with a wheel event at the point', async () => {
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'scroll', x: 10.2, y: 20.4, dx: 40, dy: 80.2, full: true },
      runner: fake,
    });
    expect(result.ok).toBe(true);
    expect(fake.scripts).toEqual([]);
    expect(fake.scrolls).toEqual([[10, 20, 40, 80]]);
    expect(scrollWheelSwift(10, 20, 40, 80)).toContain('wheel1: -80, wheel2: -40');
    expect(scrollWheelSwift(10, 20, 40, 80)).toContain('CGPoint(x: 10, y: 20)');
  });

  it('escapes typed quotes', async () => {
    const fake = withFrontWindow(runner());
    await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'type', text: 'say "hi"' },
      runner: fake,
    });
    expect(fake.scripts[0]).toBe(
      `tell application "System Events" to keystroke ${appleScriptString('say "hi"')}`,
    );
    expect(fake.scripts[0]).toContain('\\"hi\\"');
  });

  it('types a newline as return between lines', async () => {
    const fake = withFrontWindow(runner());
    await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'type', text: 'say "hi"\nnext' },
      runner: fake,
    });
    expect(fake.scripts).toEqual(typeScripts('say "hi"\nnext'));
    expect(fake.scripts[1]).toBe('tell application "System Events" to key code 36');
    expect(fake.scripts.every((script) => !script.includes('\n'))).toBe(true);
  });

  it('rejects an unknown action', async () => {
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'shell' },
      runner: fake,
    });
    expect(result.ok).toBe(false);
    expect(fake.scripts).toEqual([]);
    expect(fake.scrolls).toEqual([]);
  });
});

describe('screenshot (app window by default)', () => {
  /** A 2× window at screen (300, 120), 800×600 pt. */
  const win: FoundWindow = { id: 91, x: 300, y: 120, width: 800, height: 600, title: 'Sideboard', pid: 7 };

  /** `found` is what findWindow returns. The window list is `above` in front of it. */
  function windowRunner(found: FoundWindow | null = win, above: ListedWindow[] = []) {
    const fake = runner();
    const owners: string[] = [];
    const captured: Array<[number, string]> = [];
    fake.findWindow = vi.fn(async (owner: string) => {
      owners.push(owner);
      return found;
    });
    fake.listWindows = vi.fn(async () => [
      ...above,
      ...(found ? [{ id: found.id, x: found.x, y: found.y, width: found.width, height: found.height, owner: 'Electron', pid: found.pid }] : []),
    ]);
    fake.captureWindow = vi.fn(async (w, file) => {
      captured.push([w.id, file]);
      return { pixelWidth: w.width * 2, pixelHeight: w.height * 2, scale: 2 };
    });
    return { fake, owners, captured };
  }

  it('saves only the app window, never the display, and returns its origin', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, owners, captured } = windowRunner();
    const result = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'screenshot' },
      runner: fake,
      now: 7,
    });
    expect(result).toMatchObject({
      ok: true,
      action: 'screenshot',
      path: join(cwd, '.context', 'cli', 'computer-use-7.png'),
      windowId: 91,
      windowTitle: 'Sideboard',
      origin: { x: 300, y: 120 },
      width: 800,
      height: 600,
      scale: 2,
    });
    if (result.ok) {
      expect(result.full).toBeUndefined();
      expect(result.message).toMatch(/^Saved only the Electron window "Sideboard" \(800×600 pt\)/);
      expect(result.message).toMatch(/divide a pixel by scale 2/);
      expect(result.message).toMatch(/screen origin \(now 300, 120\)/);
      expect(result.message).toMatch(/Pass windowId 91\./);
      expect(result.message).not.toMatch(/private windows/);
    }
    expect(owners).toEqual(['Electron']);
    // Screenshot and capture ask for the owning executable to flag another worktree's app.
    expect(fake.findWindow).toHaveBeenCalledWith('Electron', { appPath: true });
    expect(captured).toEqual([[91, join(cwd, '.context', 'cli', 'computer-use-7.png')]]);
    expect(fake.shots).toEqual([]);
  });

  it('takes the window by process name', async () => {
    const { fake, owners } = windowRunner();
    await performComputerUse({
      enabled: true,
      cwd: mkdtempSync(join(tmpdir(), 'computer-use-')),
      input: { action: 'screenshot', window: ' Simulator ' },
      runner: fake,
    });
    expect(owners).toEqual(['Simulator']);
  });

  it('fails without a window instead of falling back to the full display', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, captured } = windowRunner(null);
    const result = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'screenshot' },
      runner: fake,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/^No on-screen Electron window\./);
      expect(result.error).toMatch(/does not fall back to the full display/);
    }
    expect(fake.shots).toEqual([]);
    expect(captured).toEqual([]);
    expect(existsSync(join(cwd, '.context'))).toBe(false);
  });

  it('maps a point read from the window image to the screen point under it', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake } = windowRunner();
    const posted: unknown[] = [];
    fake.postInput = async (event) => {
      posted.push(event);
      return true;
    };
    const shot = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'screenshot' },
      runner: fake,
    });
    if (!shot.ok) throw new Error(shot.error);
    // A button drawn at PNG pixel (500, 240) in the 2× window image.
    const x = 500 / shot.scale!;
    const y = 240 / shot.scale!;
    const click = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'click', x, y },
      runner: fake,
    });
    expect(click).toEqual({
      ok: true,
      action: 'click',
      message: 'Clicked 250, 120 in the Electron window (screen 550, 240).',
    });
    expect(posted).toEqual([{ type: 'click', x: shot.origin!.x + 250, y: shot.origin!.y + 120 }]);
    const scroll = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'scroll', x, y, dy: 40 },
      runner: fake,
    });
    expect(scroll.ok).toBe(true);
    expect(posted[1]).toEqual({ type: 'scroll', x: 550, y: 240, dx: 0, dy: 40 });
  });

  it('adds the window origin at click time, through the osascript fallback too', async () => {
    const { fake } = windowRunner({ ...win, x: -1440, y: 40 });
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 10.4, y: 20.6, window: 'Simulator' },
      runner: fake,
    });
    expect(result.ok).toBe(true);
    // Click and scroll skip the ps call.
    expect(fake.findWindow).toHaveBeenCalledWith('Simulator');
    expect(fake.scripts).toEqual(['tell application "System Events" to click at {-1430, 61}']);
  });

  it('refuses a point outside the window', async () => {
    const { fake } = windowRunner();
    for (const [x, y] of [
      [800, 10],
      [10, 600],
      [-1, 10],
    ]) {
      const result = await performComputerUse({
        enabled: true,
        cwd: '/tmp/wt',
        input: { action: 'click', x, y },
        runner: fake,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/is outside the Electron window \(800×600 pt\)/);
    }
    const scroll = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'scroll', x: 900, y: 10, dy: 40 },
      runner: fake,
    });
    expect(scroll.ok).toBe(false);
    expect(fake.scripts).toEqual([]);
    expect(fake.scrolls).toEqual([]);
  });

  it('does not click when the window is gone', async () => {
    const { fake } = windowRunner(null);
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 10, y: 10 },
      runner: fake,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/No on-screen Electron window/);
    expect(fake.scripts).toEqual([]);
  });

  it('full: true clicks take screen points without a window lookup', async () => {
    const { fake } = windowRunner();
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 1500, y: 900, full: true },
      runner: fake,
    });
    expect(result).toMatchObject({ ok: true, message: 'Clicked 1500, 900.' });
    expect(fake.findWindow).not.toHaveBeenCalled();
    expect(fake.listWindows).not.toHaveBeenCalled();
    expect(fake.scripts).toEqual(['tell application "System Events" to click at {1500, 900}']);
  });

  it('refuses a point where another window covers the app, naming it', async () => {
    // Chrome covers screen (500..900, 200..500): window point (250, 120) is screen (550, 240).
    const chrome: ListedWindow = { id: 5, x: 500, y: 200, width: 400, height: 300, owner: 'Google Chrome' };
    const { fake } = windowRunner(win, [chrome]);
    const posted: unknown[] = [];
    fake.postInput = async (event) => {
      posted.push(event);
      return true;
    };
    for (const action of ['click', 'scroll']) {
      const result = await performComputerUse({
        enabled: true,
        cwd: '/tmp/wt',
        input: { action, x: 250, y: 120, dy: 40 },
        runner: fake,
      });
      expect(result).toEqual({
        ok: false,
        error: `${action} point 250, 120 in the Electron window is covered by Google Chrome; bring the app forward and take a new screenshot.`,
      });
    }
    expect(posted).toEqual([]);
    expect(fake.scripts).toEqual([]);
    expect(fake.scrolls).toEqual([]);
    // A point Chrome does not cover still clicks.
    const clear = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 10, y: 10 },
      runner: fake,
    });
    expect(clear.ok).toBe(true);
    expect(posted).toEqual([{ type: 'click', x: 310, y: 130 }]);
  });

  it('refuses when the window is not in the on-screen list at that point', async () => {
    const { fake } = windowRunner();
    fake.listWindows = vi.fn(async () => []);
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 10, y: 10 },
      runner: fake,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/in the Electron window is not on screen/);
    expect(fake.scripts).toEqual([]);
  });

  it('targets the exact window by windowId, and fails when it is gone', async () => {
    const other: ListedWindow = { id: 92, x: 1200, y: 0, width: 400, height: 300, owner: 'Electron' };
    const { fake } = windowRunner(win, [other]);
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'click', x: 20, y: 30, windowId: 91 },
      runner: fake,
    });
    expect(result).toMatchObject({ ok: true, message: 'Clicked 20, 30 in the Electron window (screen 320, 150).' });
    expect(fake.findWindow).not.toHaveBeenCalled();
    expect(fake.scripts).toEqual(['tell application "System Events" to click at {320, 150}']);
    const gone = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'scroll', x: 20, y: 30, dy: 40, windowId: 1234 },
      runner: fake,
    });
    expect(gone).toEqual({
      ok: false,
      error: 'Window 1234 is no longer on screen. Take a new screenshot and use its windowId.',
    });
    expect(fake.scrolls).toEqual([]);
  });

  it('warns when the screenshot window is another worktree\'s Dev app', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const shoot = (appPath: string) =>
      performComputerUse({
        enabled: true,
        cwd,
        input: { action: 'screenshot' },
        runner: windowRunner({ ...win, appPath }).fake,
      });
    const foreign = await shoot('/Users/me/sideboard/workspaces/sideboard/other/node_modules/electron/Electron');
    expect(foreign.ok && foreign.message).toMatch(/runs from .*\/other\/node_modules\/electron\/Electron, not this worktree/);
    const own = await shoot(join(cwd, 'node_modules/electron/Electron'));
    expect(own.ok && own.message).not.toMatch(/not this worktree/);
  });

  it('hit-tests the front-to-back window list', () => {
    const list = parseWindowList(
      '[{"id":5,"owner":"Google Chrome","x":500,"y":200,"width":400,"height":300},{"id":91,"owner":"Electron","x":300,"y":120,"width":800,"height":600},{"id":0,"x":1}]\n',
    );
    expect(list.map((w) => w.id)).toEqual([5, 91]);
    expect(topWindowAt(list, 550, 240)?.owner).toBe('Google Chrome');
    expect(topWindowAt(list, 310, 130)?.id).toBe(91);
    expect(topWindowAt(list, 900, 240)?.id).toBe(91);
    expect(topWindowAt(list, 1100, 130)).toBeNull();
    expect(parseWindowList('nope')).toEqual([]);
  });

  it('describes the window default and full', () => {
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/screenshot writes a PNG of only the frontmost window of the app under test/);
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/full: true is the whole display and can show private windows/);
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/refuses a point outside that window or covered by another/);
  });
});

describe('capture (before/after evidence)', () => {
  const win: FoundWindow = { id: 77, x: 0, y: 25, width: 1200, height: 800, title: 'Sideboard', pid: 42 };
  const PPM_2X = Math.round(144 / 0.0254);

  /** Fake runner whose capture writes a real 2× PNG of `size` points (default 1200×800). */
  function captureRunner(found: FoundWindow | null = win) {
    const fake = runner();
    const owners: string[] = [];
    const captured: Array<[number, string]> = [];
    const size = { width: 1200, height: 800 };
    /** What the window shows: set `block` to change the UI between before and after. */
    const look: { block: Block | null } = { block: null };
    fake.findWindow = vi.fn(async (owner: string) => {
      owners.push(owner);
      return found;
    });
    fake.captureWindow = vi.fn(async (w, file) => {
      captured.push([w.id, file]);
      writeFileSync(file, pixelPng(size.width * 2, size.height * 2, PPM_2X, look.block));
      return { pixelWidth: size.width * 2, pixelHeight: size.height * 2, scale: 2 };
    });
    return { fake, owners, captured, size, look };
  }

  it('saves only the window, tagged, under .context/evidence, and pairs before with after', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, owners, captured, look } = captureRunner();
    const before = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'capture', evidence: 'before', label: 'Review Tab' },
      runner: fake,
      now: 1765400000000,
    });
    expect(before).toMatchObject({
      ok: true,
      action: 'capture',
      evidence: 'before',
      label: 'review-tab',
      path: '.context/evidence/1765400000000-review-tab-before.png',
      width: 1200,
      height: 800,
    });
    if (before.ok) expect(before.message).toMatch(/capture evidence after with label review-tab/);
    look.block = { x: 100, y: 100, w: 240, h: 60 };
    const after = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'capture', evidence: 'after', label: 'review-tab', window: 'Simulator' },
      runner: fake,
      now: 1765400060000,
    });
    expect(after.ok).toBe(true);
    if (after.ok) expect(after.message).toMatch(/Proof tab/);
    expect(owners).toEqual(['Electron', 'Simulator']);
    expect(captured.map(([id]) => id)).toEqual([77, 77]);
    expect(fake.findWindow).toHaveBeenCalledWith('Electron', { appPath: true });
    expect(captured[0][1]).toBe(
      join(cwd, '.context', 'evidence', '1765400000000-review-tab-before.png'),
    );
    expect(fake.shots).toEqual([]);
    expect(existsSync(join(cwd, '.context', 'evidence'))).toBe(true);
  });

  it('names the window and flags an after whose size differs from its before', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, size, look } = captureRunner();
    const capture = (evidence: string, now: number) =>
      performComputerUse({
        enabled: true,
        cwd,
        input: { action: 'capture', evidence, label: 'tab' },
        runner: fake,
        now,
      });
    const before = await capture('before', 1765400000000);
    expect(before).toMatchObject({ ok: true, windowTitle: 'Sideboard' });
    if (before.ok) {
      expect(before.message).toMatch(/^Saved only the Electron window "Sideboard" \(1200×800 pt\)/);
      expect(before.beforeSize).toBeUndefined();
    }
    look.block = { x: 0, y: 0, w: 80, h: 24 };
    const same = await capture('after', 1765400001000);
    expect(same.ok && same.beforeSize).toBeUndefined();
    if (same.ok) expect(same.message).not.toMatch(/its before was/);
    size.width = 1000;
    const resized = await capture('after', 1765400002000);
    expect(resized).toMatchObject({ ok: true, width: 1000, beforeSize: { width: 1200, height: 800 } });
    if (resized.ok) {
      expect(resized.message).toMatch(/This after is 1000×800 pt but its before was 1200×800 pt/);
    }
  });

  it('does not save an after with no UI change: identical, or only a blinking caret', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, look } = captureRunner();
    const capture = (evidence: string, now: number) =>
      performComputerUse({ enabled: true, cwd, input: { action: 'capture', evidence, label: 'card' }, runner: fake, now });
    expect((await capture('before', 1765400000000)).ok).toBe(true);
    const identical = await capture('after', 1765400001000);
    expect(identical.ok).toBe(false);
    if (!identical.ok) expect(identical.error).toMatch(/^No UI change: this after looks the same as the before of card/);
    // A 2×37 px caret in the composer.
    look.block = { x: 666, y: 1403, w: 2, h: 37 };
    expect((await capture('after', 1765400002000)).ok).toBe(false);
    const pairs = await listEvidencePairs(cwd);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]).toMatchObject({ label: 'card', after: null });
    expect(existsSync(join(cwd, '.context/evidence/1765400002000-card-after.png'))).toBe(false);
    // The change shows: now it is a pair.
    look.block = { x: 40, y: 40, w: 300, h: 80 };
    expect(await capture('after', 1765400003000)).toMatchObject({ ok: true, path: '.context/evidence/1765400003000-card-after.png' });
    expect((await listEvidencePairs(cwd))[0]?.after?.at).toBe(1765400003000);
  });

  it('compares pixels: a caret is not a change, a badge, a 1px row, and a resize are', () => {
    const base = pixelPng(200, 120, 1, null);
    expect(visibleChange(base, pixelPng(200, 120, 1, null))?.changed).toBe(false);
    expect(visibleChange(base, pixelPng(200, 120, 1, { x: 60, y: 40, w: 2, h: 37 }))).toEqual({
      changed: false,
      pixels: 74,
      box: { x: 60, y: 40, width: 2, height: 37 },
    });
    expect(visibleChange(base, pixelPng(200, 120, 1, { x: 0, y: 0, w: 40, h: 12 }))?.changed).toBe(true);
    expect(visibleChange(base, pixelPng(200, 120, 1, { x: 0, y: 50, w: 200, h: 1 }))?.changed).toBe(true);
    expect(visibleChange(base, pixelPng(210, 120, 1, null))?.changed).toBe(true);
    expect(visibleChange(png({ width: 10, height: 10 }), png({ width: 10, height: 11 }))).toBeNull();
  });

  it('flags an Electron window that runs from another worktree', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const elsewhere = '/Users/me/sideboard/workspaces/sideboard/other/node_modules/electron/Electron';
    const foreign = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'capture', evidence: 'before' },
      runner: captureRunner({ ...win, appPath: elsewhere }).fake,
    });
    expect(foreign.ok && foreign.message).toMatch(/runs from .*\/other\/node_modules\/electron\/Electron, not this worktree/);
    const own = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'capture', evidence: 'before' },
      runner: captureRunner({ ...win, appPath: join(cwd, 'node_modules/electron/Electron') }).fake,
    });
    expect(own.ok && own.message).not.toMatch(/not this worktree/);
    const simulator = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'capture', evidence: 'before', window: 'Simulator' },
      runner: captureRunner({ ...win, appPath: '/Applications/Xcode.app/Simulator' }).fake,
    });
    expect(simulator.ok && simulator.message).not.toMatch(/not this worktree/);
  });

  it('requires before or after and an on-screen window', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, captured } = captureRunner(null);
    const untagged = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'capture' },
      runner: fake,
    });
    expect(untagged).toEqual({ ok: false, error: 'capture requires evidence before or after' });
    const missing = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'capture', evidence: 'after' },
      runner: fake,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toMatch(/No on-screen Electron window/);
    expect(captured).toEqual([]);
    expect(await listEvidencePairs(cwd)).toEqual([]);
  });

  it('is off with the Advanced setting', async () => {
    const { fake, owners } = captureRunner();
    const result = await performComputerUse({
      enabled: false,
      cwd: '/tmp/wt',
      input: { action: 'capture', evidence: 'before' },
      runner: fake,
    });
    expect(result.ok).toBe(false);
    expect(owners).toEqual([]);
  });

  it('parses the window finder output', () => {
    expect(
      parseFoundWindow('{"id":12,"x":0,"y":25,"width":900,"height":700,"title":"Sideboard","pid":9}\n'),
    ).toEqual({ id: 12, x: 0, y: 25, width: 900, height: 700, title: 'Sideboard', pid: 9 });
    expect(parseFoundWindow('{"id":12,"x":0,"y":25,"width":900,"height":700}')).toMatchObject({
      title: '',
      pid: 0,
    });
    expect(parseFoundWindow('')).toBeNull();
    expect(parseFoundWindow('nope')).toBeNull();
  });

  it('tells the worker when to capture', () => {
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/capture evidence before once the app shows the surface, before you edit it/);
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/capture evidence after once the change is built and exercised/);
    expect(COMPUTER_USE_DESCRIPTION).toMatch(/Proof tab/);
  });
});
