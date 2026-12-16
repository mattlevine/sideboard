import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BAND_SKIP,
  DEV_PORT_BAND,
  fillPortRange,
  reservePort,
  reservePortRange,
  tryReservePort,
  type PortReservation,
} from './port-range.js';
import { occupyPort, stillAlive } from './listener-fixture.js';

describe('reservePort', () => {
  it('holds the port until release so a second reserve cannot steal it', async () => {
    const { createServer } = await import('node:net');
    const held = await reservePort();
    const conflict = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(true));
      server.listen(held.port, '127.0.0.1', () => {
        server.close(() => resolve(false));
      });
    });
    expect(conflict).toBe(true);
    await held.release();
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(held.port, '127.0.0.1', () => {
        server.close(() => resolve(true));
      });
    });
    expect(free).toBe(true);
  });
});

describe('reservePortRange sticky ports', () => {
  it('reuses preferred ports when they are free', async () => {
    const first = await reservePortRange(2);
    const ports = first.map((h) => h.port);
    await Promise.all(first.map((h) => h.release()));
    const again = await reservePortRange(2, { preferred: ports });
    expect(again.map((h) => h.port)).toEqual(ports);
    await Promise.all(again.map((h) => h.release()));
  });

  it('kills a leftover listener in this worktree and reuses the port', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-reclaim-'));
    const { child, port } = await occupyPort(wt);
    try {
      const held = await reservePortRange(1, { preferred: [port], worktreePath: wt });
      expect(held[0]!.port).toBe(port);
      await held[0]!.release();
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('does not steal a sibling worktree listener', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'sideboard-sib-'));
    const here = join(parent, 'nycfc');
    const other = join(parent, 'ajax');
    mkdirSync(here);
    mkdirSync(other);
    const { child, port } = await occupyPort(other);
    try {
      const held = await reservePortRange(1, { preferred: [port], worktreePath: here });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('does not steal a listener from an unrelated checkout (not a sibling)', async () => {
    const here = mkdtempSync(join(tmpdir(), 'sideboard-unrel-here-'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'sideboard-unrel-other-'));
    const { child, port } = await occupyPort(elsewhere);
    try {
      const held = await reservePortRange(1, { preferred: [port], worktreePath: here });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('does not reclaim a held preferred port without a worktree path', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-reclaim-nowt-'));
    const { child, port } = await occupyPort(wt);
    try {
      const held = await reservePortRange(1, { preferred: [port] });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('keeps SIDEBOARD_PORT when a sibling holds a later slot in the range', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'sideboard-sib-slot-'));
    const here = join(parent, 'nycfc');
    const other = join(parent, 'ajax');
    mkdirSync(here);
    mkdirSync(other);
    const { child, port: siblingPort } = await occupyPort(other);
    // SIDEBOARD_PORT is free (we only just released our own hold on it); the
    // later slot is the sibling's live listener.
    const [first] = await reservePortRange(1);
    const ports = [first!.port, siblingPort];
    await first!.release();
    try {
      const held = await reservePortRange(2, { preferred: ports, worktreePath: here });
      expect(held[0]!.port).toBe(ports[0]);
      expect(held).toHaveLength(2);
      await Promise.all(held.map((h) => h.release()));
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('allocates a fresh range as a contiguous block outside the ephemeral range', async () => {
    const held = await reservePortRange(10);
    try {
      const ports = held.map((h) => h.port);
      expect(ports).toEqual(ports.map((_, i) => ports[0]! + i));
      expect(ports[0]!).toBeGreaterThanOrEqual(DEV_PORT_BAND.first);
      expect(ports[9]!).toBeLessThanOrEqual(DEV_PORT_BAND.last);
      // Below Linux's 32768 and macOS/Windows's 49152 ephemeral floors.
      expect(DEV_PORT_BAND.last).toBeLessThan(32768);
    } finally {
      await Promise.all(held.map((h) => h.release()));
    }
  });

  it('leaves another script’s free reserved ports alone', async () => {
    const blocked = await reservePortRange(3);
    const avoid = blocked.map((h) => h.port);
    await Promise.all(blocked.map((h) => h.release()));
    const held = await reservePortRange(3, { avoid });
    try {
      expect(held.map((h) => h.port).some((p) => avoid.includes(p))).toBe(false);
    } finally {
      await Promise.all(held.map((h) => h.release()));
    }
  });

  it('does not kill another script when its port is reserved', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'sideboard-avoid-kill-'));
    const { child, port } = await occupyPort(wt);
    try {
      const held = await reservePortRange(1, {
        preferred: [port],
        worktreePath: wt,
        avoid: [port],
      });
      expect(held[0]!.port).not.toBe(port);
      await held[0]!.release();
      expect(await stillAlive(child)).toBe(true);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('fillPortRange', () => {
  it('never fills a slot with a BAND_SKIP service port', async () => {
    // A reclaimed SIDEBOARD_PORT just below MongoDB's 27017-27019. Hold it
    // ourselves (first free one) so no other worker can race it.
    let primary: PortReservation | null = null;
    for (let p = 27008; p <= 27016 && !primary; p++) primary = await tryReservePort(p);
    expect(primary).not.toBeNull();
    const held = await fillPortRange([primary!], 10, new Set());
    try {
      const ports = held.map((h) => h.port);
      expect(ports).toHaveLength(10);
      expect(ports[0]).toBe(primary!.port);
      expect(ports.filter((p) => BAND_SKIP.has(p))).toEqual([]);
    } finally {
      await Promise.all(held.map((h) => h.release()));
    }
  });
});
