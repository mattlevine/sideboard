import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { occupyPort } from './listener-fixture.js';
import { reservePortRange } from './port-range.js';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('occupyPort fixture', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sideboard-occupy-'));

  it('gives up after a bounded number of tries when every port is taken', async () => {
    const [held] = await reservePortRange(1);
    try {
      const band = { first: held!.port, last: held!.port };
      const started = Date.now();
      await expect(occupyPort(cwd, { band })).rejects.toThrow(/child exited 1: EADDRINUSE/);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await held!.release();
    }
  });

  it('does not retry a bind error other than EADDRINUSE', async () => {
    // TEST-NET-1 is never a local address: bind fails with EADDRNOTAVAIL.
    await expect(occupyPort(cwd, { host: '192.0.2.1' })).rejects.toThrow(
      /child exited 1: EADDRNOTAVAIL/,
    );
  });

  it('kills the child when it does not listen in time', async () => {
    const err = await occupyPort(cwd, { timeoutMs: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const pid = (err as { pid?: number }).pid;
    expect(pid).toBeGreaterThan(0);
    const deadline = Date.now() + 2000;
    while (alive(pid!) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(alive(pid!)).toBe(false);
  });
});
