import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { listEvidencePairs } from './evidence.js';
import {
  appleScriptString,
  COMPUTER_USE_DESCRIPTION,
  parseFoundWindow,
  performComputerUse,
  typeScripts,
  pngPointSize,
  pointGeometry,
  scrollWheelSwift,
  type ComputerUseRunner,
  type FoundWindow,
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
    captureWindow: vi.fn(async () => capture),
  };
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

  it('returns point size and scale so clicks are not PNG pixels', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'screenshot' },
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
      expect(result.message).toContain('screencapture -x -o -l <windowId>');
    }
    expect(fake.shots).toEqual([join(cwd, '.context', 'cli', 'computer-use-42.png')]);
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
      input: { action: 'click', x: 10.2, y: 20.8 },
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
      input: { action: 'click', x: 10.2, y: 20.8 },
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
      input: { action: 'scroll', x: 10.2, y: 20.4, dx: 40, dy: 80.2 },
      runner: fake,
    });
    expect(result.ok).toBe(true);
    expect(fake.scripts).toEqual([]);
    expect(fake.scrolls).toEqual([[10, 20, 40, 80]]);
    expect(scrollWheelSwift(10, 20, 40, 80)).toContain('wheel1: -80, wheel2: -40');
    expect(scrollWheelSwift(10, 20, 40, 80)).toContain('CGPoint(x: 10, y: 20)');
  });

  it('escapes typed quotes', async () => {
    const fake = runner();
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
    const fake = runner();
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

describe('capture (before/after evidence)', () => {
  const win: FoundWindow = { id: 77, x: 0, y: 25, width: 1200, height: 800, title: 'Sideboard', pid: 42 };
  const PPM_2X = Math.round(144 / 0.0254);

  /** Fake runner whose capture writes a real 2× PNG of `size` points (default 1200×800). */
  function captureRunner(found: FoundWindow | null = win) {
    const fake = runner();
    const owners: string[] = [];
    const captured: Array<[number, string]> = [];
    const size = { width: 1200, height: 800 };
    fake.findWindow = vi.fn(async (owner: string) => {
      owners.push(owner);
      return found;
    });
    fake.captureWindow = vi.fn(async (w, file) => {
      captured.push([w.id, file]);
      writeFileSync(file, png({ width: size.width * 2, height: size.height * 2, ppm: PPM_2X }));
      return { pixelWidth: size.width * 2, pixelHeight: size.height * 2, scale: 2 };
    });
    return { fake, owners, captured, size };
  }

  it('saves only the window, tagged, under .context/evidence, and pairs before with after', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, owners, captured } = captureRunner();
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
    expect(captured[0][1]).toBe(
      join(cwd, '.context', 'evidence', '1765400000000-review-tab-before.png'),
    );
    expect(fake.shots).toEqual([]);
    expect(existsSync(join(cwd, '.context', 'evidence'))).toBe(true);
  });

  it('names the window and flags an after whose size differs from its before', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const { fake, size } = captureRunner();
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
