import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  appleScriptString,
  matchWindow,
  parseWindowList,
  performComputerUse,
  windowGeometry,
  windowsCovering,
  WINDOW_LIST_SWIFT,
  type WindowInfo,
  typeScripts,
  pngPointSize,
  pointGeometry,
  scrollWheelSwift,
  type ComputerUseRunner,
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

const WINDOWS: WindowInfo[] = [
  { id: 11, app: 'Terminal', title: 'zsh', x: 0, y: 25, width: 800, height: 600 },
  { id: 42, app: 'Electron', title: 'Sideboard', x: 100, y: 60, width: 1200, height: 800 },
  { id: 77, app: 'Safari', title: 'Private notes', x: 300, y: 40, width: 900, height: 700 },
];

function runner(): ComputerUseRunner & {
  scripts: string[];
  shots: string[];
  windowShots: Array<[string, number]>;
  scrolls: Array<[number, number, number, number]>;
} {
  const scripts: string[] = [];
  const shots: string[] = [];
  const windowShots: Array<[string, number]> = [];
  const scrolls: Array<[number, number, number, number]> = [];
  const capture: ScreenshotCapture = { pixelWidth: 200, pixelHeight: 100, scale: 2 };
  return {
    scripts,
    shots,
    windowShots,
    scrolls,
    screenshot: vi.fn(async (file: string) => {
      shots.push(file);
      return capture;
    }),
    listWindows: vi.fn(async () => WINDOWS),
    screenshotWindow: vi.fn(async (file: string, window: WindowInfo) => {
      windowShots.push([file, window.id]);
      return { pixelWidth: window.width * 2, pixelHeight: window.height * 2, scale: 2 };
    }),
    runAppleScript: vi.fn(async (script: string) => {
      scripts.push(script);
    }),
    scroll: vi.fn(async (x: number, y: number, dx: number, dy: number) => {
      scrolls.push([x, y, dx, dy]);
    }),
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

describe('window capture', () => {
  it('puts a window PNG pixel back in screen points from the window origin', () => {
    const geo = windowGeometry(
      { pixelWidth: 2400, pixelHeight: 1600, scale: 1 },
      { x: 100, y: 60, width: 1200 },
    );
    expect(geo).toEqual({ width: 1200, height: 800, scale: 2, origin: { x: 100, y: 60 } });
    // Pixel (500, 300) in the PNG is screen point origin + pixel / scale.
    expect([geo.origin.x + 500 / geo.scale, geo.origin.y + 300 / geo.scale]).toEqual([350, 210]);
  });

  it('keeps a 1× window at scale 1 and rounds a fractional origin', () => {
    expect(
      windowGeometry({ pixelWidth: 640, pixelHeight: 480, scale: 2 }, { x: -1280.4, y: 22.6, width: 640 }),
    ).toEqual({ width: 640, height: 480, scale: 1, origin: { x: -1280, y: 23 } });
  });

  it('parses the CGWindowList JSON and drops slivers', () => {
    const json = JSON.stringify([
      { id: 5, app: 'Electron', title: 'Sideboard', x: 10.2, y: 30, width: 1000, height: 700 },
      { id: 6, app: 'Control Center', title: '', x: 0, y: 0, width: 30, height: 24 },
      { id: 'bad', app: 'X' },
    ]);
    expect(parseWindowList(json)).toEqual([
      { id: 5, app: 'Electron', title: 'Sideboard', x: 10, y: 30, width: 1000, height: 700 },
    ]);
    expect(() => parseWindowList('nope')).toThrow(/not JSON/);
    expect(WINDOW_LIST_SWIFT).toContain('CGWindowListCopyWindowInfo');
  });

  it('matches front, an app name, or a title substring, frontmost first', () => {
    const front = matchWindow(WINDOWS, 'front');
    expect(front.ok && front.window.id).toBe(11);
    const byTitle = matchWindow(WINDOWS, 'sideboard');
    expect(byTitle.ok && byTitle.window.id).toBe(42);
    const byApp = matchWindow(WINDOWS, 'safari');
    expect(byApp.ok && byApp.window.id).toBe(77);
    const byAppPart = matchWindow(WINDOWS, 'Electr');
    expect(byAppPart.ok && byAppPart.window.id).toBe(42);
  });

  it('names the windows in front that cover part of the target', () => {
    expect(windowsCovering(WINDOWS, WINDOWS[1]).map((w) => w.id)).toEqual([11]);
    expect(windowsCovering(WINDOWS, WINDOWS[0])).toEqual([]);
    const apart = { ...WINDOWS[0], x: 5000 };
    expect(windowsCovering([apart, WINDOWS[1]], WINDOWS[1])).toEqual([]);
  });

  it('shortens a long window title in the list', () => {
    const long = { ...WINDOWS[0], title: 'x'.repeat(200) };
    const miss = matchWindow([long], 'Figma');
    expect(!miss.ok && miss.error).toContain(`Terminal — ${'x'.repeat(59)}…`);
  });

  it('names the visible windows when nothing matches', () => {
    const miss = matchWindow(WINDOWS, 'Figma');
    expect(miss.ok).toBe(false);
    if (!miss.ok) {
      expect(miss.error).toMatch(/No window matches "Figma"/);
      expect(miss.error).toContain('Terminal — zsh');
      expect(miss.error).toContain('Electron — Sideboard');
      expect(miss.error).toMatch(/Nothing was captured/);
    }
    const none = matchWindow([], 'front');
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toMatch(/No windows are visible/);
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
    }
    expect(fake.shots).toEqual([join(cwd, '.context', 'cli', 'computer-use-42.png')]);
  });

  it('captures only the named window and returns its origin', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'screenshot', window: 'Sideboard' },
      runner: fake,
      now: 7,
    });
    const file = join(cwd, '.context', 'cli', 'computer-use-7.png');
    expect(fake.shots).toEqual([]);
    expect(fake.windowShots).toEqual([[file, 42]]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.path).toBe(file);
      expect(result.origin).toEqual({ x: 100, y: 60 });
      expect(result.width).toBe(1200);
      expect(result.height).toBe(800);
      expect(result.scale).toBe(2);
      expect(result.window).toEqual({ app: 'Electron', title: 'Sideboard' });
      expect(result.message).toMatch(/only the window Electron — Sideboard/);
      expect(result.message).toContain('x = 100 + px / 2, y = 60 + py / 2');
      expect(result.message).toMatch(/approves this exact image/);
      expect(result.message).toMatch(/pr-images/);
      expect(result.message).not.toMatch(/full display/);
      expect(result.message).toMatch(/in front of part of it \(Terminal\).*Bring this window to the front/);
    }
  });

  it('errors with the window list and writes nothing when no window matches', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'computer-use-'));
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd,
      input: { action: 'screenshot', window: 'Figma' },
      runner: fake,
      now: 9,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('Safari — Private notes');
    expect(fake.shots).toEqual([]);
    expect(fake.windowShots).toEqual([]);
    expect(existsSync(join(cwd, '.context', 'cli', 'computer-use-9.png'))).toBe(false);
  });

  it('rejects a blank window instead of capturing the display', async () => {
    const fake = runner();
    const result = await performComputerUse({
      enabled: true,
      cwd: '/tmp/wt',
      input: { action: 'screenshot', window: '  ' },
      runner: fake,
    });
    expect(result.ok).toBe(false);
    expect(fake.shots).toEqual([]);
    expect(fake.windowShots).toEqual([]);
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
