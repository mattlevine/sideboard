import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchComputerUseWindow,
  postComputerUseBridge,
  readComputerUseBridge,
  windowCaptureError,
  type ComputerUseWindow,
} from '@sideboard-ai/core';
import { closeComputerUseBridge, listenComputerUseBridge } from './computer-use-server';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('computer use bridge server', () => {
  it('rejects a bad token and posts a valid click', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-server-'));
    dirs.push(dir);
    const file = join(dir, 'computer-use-bridge.json');
    const seen: unknown[] = [];
    const running = await listenComputerUseBridge(
      {
        postEvent(event) {
          seen.push(event);
        },
        async capturePng() {
          return { png: Buffer.from('not-a-png-but-long-enough!!'), scale: 2 };
        },
        async captureWindowPng() {
          throw new Error('not in this test');
        },
      },
      file,
    );
    const info = readComputerUseBridge(file);
    expect(info?.port).toBe(running.port);
    const denied = await fetch(`http://127.0.0.1:${running.port}/v1/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
      body: JSON.stringify({ type: 'click', x: 1, y: 2 }),
    });
    expect(denied.status).toBe(403);
    expect(seen).toEqual([]);
    expect(await postComputerUseBridge({ type: 'click', x: 8, y: 9 }, file)).toBe(true);
    expect(seen).toEqual([{ type: 'click', x: 8, y: 9 }]);
    const shot = await fetch(`http://127.0.0.1:${running.port}/v1/screenshot`, {
      method: 'POST',
      headers: { authorization: `Bearer ${info?.token}` },
    });
    expect(shot.headers.get('x-sideboard-scale')).toBe('2');
    expect(Buffer.from(await shot.arrayBuffer()).toString()).toBe('not-a-png-but-long-enough!!');
    closeComputerUseBridge(running, file);
    expect(readComputerUseBridge(file)).toBeNull();
  });

  it('leaves the bridge file when another process owns the port', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-server-'));
    dirs.push(dir);
    const file = join(dir, 'computer-use-bridge.json');
    const running = await listenComputerUseBridge(
      {
        postEvent() {},
        async capturePng() {
          return { png: Buffer.from('not-a-png-but-long-enough!!'), scale: 1 };
        },
        async captureWindowPng() {
          throw new Error('not in this test');
        },
      },
      file,
    );
    const other = { port: running.port === 65535 ? 1 : running.port + 1, token: 'c'.repeat(32) };
    writeFileSync(file, JSON.stringify(other), { mode: 0o600 });
    closeComputerUseBridge(running, file);
    expect(readComputerUseBridge(file)).toEqual(other);
  });

  it('captures one window and rejects a bad window', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-server-'));
    dirs.push(dir);
    const file = join(dir, 'computer-use-bridge.json');
    const asked: ComputerUseWindow[] = [];
    const running = await listenComputerUseBridge(
      {
        postEvent() {},
        async capturePng() {
          throw new Error('full display is not used here');
        },
        async captureWindowPng(win) {
          asked.push(win);
          return { png: Buffer.from('window-png-bytes-long-enough!!'), scale: 2 };
        },
      },
      file,
    );
    const win = { id: 4242, x: 10, y: 20, width: 800, height: 600 };
    const shot = await fetchComputerUseWindow(win, file);
    expect(asked).toEqual([win]);
    expect(shot?.scale).toBe(2);
    expect(shot?.png.toString()).toBe('window-png-bytes-long-enough!!');
    await expect(fetchComputerUseWindow({ ...win, id: 0 }, file)).rejects.toThrow('invalid window');
    closeComputerUseBridge(running, file);
  });

  it('relays a window macOS cannot draw, which core turns into a wake-the-Mac error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-server-'));
    dirs.push(dir);
    const file = join(dir, 'computer-use-bridge.json');
    const running = await listenComputerUseBridge(
      {
        postEvent() {},
        async capturePng() {
          throw new Error('full display is not used here');
        },
        async captureWindowPng(win) {
          // What the app's screencapture child prints with the lid closed (2026-12-19).
          throw new Error(`Command failed: screencapture -x -o -l ${win.id} /tmp/w.png\ncould not create image from window\n`);
        },
      },
      file,
    );
    const win = { id: 2770, x: 224, y: 83, width: 1280, height: 840 };
    const err = await fetchComputerUseWindow(win, file).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/could not create image from window/);
    const explained = await windowCaptureError(win.id, err, {
      displayState: async () => ({ asleep: true, locked: false }),
      listWindows: async () => [{ ...win, owner: 'Electron' }],
    });
    expect((explained as Error).message).toMatch(
      /^Could not capture window 2770: this Mac's display is off \(lid closed or asleep\).*Retrying will not help/,
    );
    closeComputerUseBridge(running, file);
  });

  it('falls back when the app has no window endpoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cu-server-'));
    dirs.push(dir);
    const file = join(dir, 'computer-use-bridge.json');
    const server = createServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    writeFileSync(file, JSON.stringify({ port, token: 't'.repeat(32) }), { mode: 0o600 });
    expect(
      await fetchComputerUseWindow({ id: 1, x: 0, y: 0, width: 10, height: 10 }, file),
    ).toBeNull();
    server.close();
  });
});
