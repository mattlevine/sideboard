import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneCheckout, cloneNote } from './clone-checkout.js';

/** Why a clone failed is read from setup.log, which keeps the lines of every clone before it. */

vi.mock('./host-link.js', () => ({ fetchLaunchEnv: async () => ({ launchId: 'ln_1', env: {} }) }));

describe('the reason a clone failed', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clone-note-'));
    writeFileSync(join(dir, 'setup.log'), '2026-12-01T00:00:00.000Z fatal: an earlier clone’s reason – with non-ASCII\n');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const clone = (says: string, checkoutDir = join(dir, 'checkout')) =>
    cloneCheckout({
      boot: { workspaceId: 'ws_1', repo: 'owner/repo', branch: 'main' },
      storeDir: dir,
      checkoutDir,
      spawner: {
        spawn: () => {
          const stderr = new PassThrough();
          const exit = new Promise<number>((resolve) => stderr.on('end', () => setImmediate(resolve, 128)));
          stderr.end(says);
          return { stdout: new PassThrough(), stderr, exit, kill: () => {} };
        },
        killAll: async () => {},
      },
      target: {},
      machineToken: 't',
      now: () => 0,
      say: () => {},
      stopped: () => false,
      launchEnded: () => {},
    } as unknown as Parameters<typeof cloneCheckout>[0]);

  it('is git’s fatal line from this clone', async () => {
    expect(await clone("Cloning into 'checkout'...\nfatal: this clone’s reason\nand the repository exists.\n")).toBe('failed');
    expect(cloneNote(dir)).toBe(': fatal: this clone’s reason');
  });

  it('is nothing when this clone wrote nothing, not an earlier one’s', async () => {
    expect(await clone('')).toBe('failed');
    expect(cloneNote(dir)).toBe('');
  });

  it('is nothing when this start cloned nothing', async () => {
    expect(await clone('fatal: unused\n', dir)).toBeNull();
    expect(cloneNote(dir)).toBe('');
  });
});
