import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AskDesk, UPDATE_SIDEBOARD } from './ask-desk.js';
import { DeviceTrust } from './device-trust.js';
import type { WorkspaceEvent } from './wire.js';
import { WorkspaceStore } from './workspace-store.js';
import type { TurnAsk } from '../turn-ask.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

function desk(limit: number | null) {
  const dir = mkdtempSync(join(tmpdir(), 'ask-desk-'));
  dirs.push(dir);
  const store = new WorkspaceStore(dir, 'ws-a', () => 1);
  const forwarded: WorkspaceEvent[] = [];
  const asks = new AskDesk({ store, trust: new DeviceTrust(dir, 'host'), workspaceId: 'ws-a', hostKey: 'host', hostBoot: () => 'boot', hostAskLimit: () => limit, forward: (e) => void forwarded.push(...e), now: () => 1, holdMs: 20 });
  return { store, forwarded, asks };
}

const plan = (length: number): TurnAsk => ({ kind: 'plan', plan: 'x'.repeat(length), cut: false });

describe('what the cloud host cannot carry is never journaled (F2)', () => {
  it('says to update under a host from before F2, whatever the size', async () => {
    const t = desk(null);
    const outcome = await t.asks.ask('c', plan(10), { closes: 'answer' });
    expect(outcome).toMatchObject({ kind: 'unavailable', message: expect.stringContaining(UPDATE_SIDEBOARD) });
    expect(t.forwarded).toHaveLength(0);
    expect(t.store.allAsks()).toHaveLength(0);
  });

  it('says an ask is too long rather than journaling one the host would refuse', async () => {
    const t = desk(4096);
    expect(await t.asks.ask('c', plan(5000), { closes: 'answer' })).toMatchObject({ kind: 'unavailable', message: expect.stringContaining('too long') });
    expect(t.forwarded).toHaveLength(0);
    // One that fits is asked as usual.
    expect(await t.asks.ask('c', plan(100), { closes: 'answer' })).toEqual({ kind: 'held' });
    expect(t.forwarded.map((e) => e.kind)).toEqual(['ask']);
  });
});
