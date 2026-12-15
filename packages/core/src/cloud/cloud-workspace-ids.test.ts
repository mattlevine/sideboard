import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HostJournal } from './host/host-journal.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { MachineRegistry, type WorkspaceRow } from './host/machine-registry.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import type { WorkspaceEvent } from './workspace/wire.js';

/**
 * Workspace ids and source ids (docs/system/self-hosted-cloud.md §18.2). S3
 * found a workspace bound as `ws-a` (not `ws_` and 8–40 characters) made the
 * host journal `ws-a:…:1` over and over: the journal recorded source heads only
 * for ids matching `ws_…`, so it never knew it held that event; the next event
 * asked for a replay from 0, which journaled event 1 again, and so on.
 */

const row = (workspaceId: string): WorkspaceRow => ({ machineId: 'm1', workspaceId, project: '/a', address: null, tokenHash: 'h', repo: '', branch: '', title: 't', volumeId: null, createdAt: 1, createOpId: null, state: 'stopped', taintMarker: null, lastActivity: null });

describe('workspace ids', () => {
  let stack: CloudStack | undefined;
  const dirs: string[] = [];
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('the registry refuses an invalid workspace id, on upsert and from its file, and so does the test helper', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-'));
    dirs.push(dir);
    const reg = new MachineRegistry(dir);
    for (const bad of ['ws-a', 'ws_short', `ws_${'x'.repeat(41)}`, 'evil:ws_abcdefgh']) expect(() => reg.upsert(row(bad))).toThrow(/invalid workspace id/);
    reg.upsert(row('ws_abcdefgh12'));
    expect(reg.all().map((r) => r.workspaceId)).toEqual(['ws_abcdefgh12']);
    writeFileSync(join(dir, 'workspaces.json'), JSON.stringify([row('ws-a'), row('ws_abcdefgh12')]));
    expect(new MachineRegistry(dir).all().map((r) => r.workspaceId)).toEqual(['ws_abcdefgh12']);
    stack = await startCloudStack();
    const ws = await startWorkspaces(stack);
    try {
      await expect(ws.machine({ project: '/a', workspaceId: 'ws-a' })).rejects.toThrow(/invalid workspace id/);
    } finally {
      await ws.close();
    }
  });

  it('the journal records every source id it holds, so it never takes one twice, valid or not', () => {
    const dir = mkdtempSync(join(tmpdir(), 'journal-'));
    dirs.push(dir);
    const journal = new HostJournal(dir, Date.now);
    for (const id of ['ws-a:g1:1', 'ws_abcdefgh12:g1:1']) {
      expect(journal.hasSource(id)).toBe(false);
      journal.append('turn', {}, id);
      expect(journal.hasSource(id)).toBe(true);
    }
    expect(journal.sourceHeads('ws-a')).toEqual({ g1: 1 });
    // And after a restart, from the saved heads.
    expect(new HostJournal(dir, Date.now).hasSource('ws-a:g1:1')).toBe(true);
  });

  it('a connection bound to an invalid workspace id journals nothing, however often its events and replays come', async () => {
    stack = await startCloudStack();
    const host = stack.host;
    const workspaces = new HostWorkspaces(host);
    const conn = { machine: { machineId: 'm1', workspaceId: 'ws-a', project: '/a', address: null }, send: () => {} };
    const event = (seq: number): WorkspaceEvent => ({ id: `ws-a:g1:${seq}`, wgen: 'g1', seq, kind: 'turn', at: seq, body: {} });
    const feed = (events: WorkspaceEvent[]) => (workspaces as unknown as { journalEvents(c: unknown, e: WorkspaceEvent[]): void }).journalEvents(conn, events);
    const before = host.journal.head?.seq ?? 0;
    // What the workspace sends, then what it replays when asked: the loop's shape.
    for (let i = 0; i < 5; i++) feed([event(1), event(2)]);
    expect(host.journal.after(before).filter((e) => e.id.startsWith('ws-a:'))).toEqual([]);
    workspaces.close();
  });

  it('a valid workspace whose events and replays repeat journals each source id once', async () => {
    stack = await startCloudStack();
    const host = stack.host;
    const workspaces = new HostWorkspaces(host);
    const conn = { machine: { machineId: 'm1', workspaceId: 'ws_abcdefgh12', project: '/a', address: null }, send: () => {} };
    const event = (seq: number): WorkspaceEvent => ({ id: `ws_abcdefgh12:g1:${seq}`, wgen: 'g1', seq, kind: 'turn', at: seq, body: {} });
    const feed = (events: WorkspaceEvent[]) => (workspaces as unknown as { journalEvents(c: unknown, e: WorkspaceEvent[]): void }).journalEvents(conn, events);
    const before = host.journal.head?.seq ?? 0;
    for (let i = 0; i < 5; i++) feed([event(1), event(2), event(1)]);
    expect(host.journal.after(before).filter((e) => e.id.startsWith('ws_abcdefgh12:')).map((e) => e.id)).toEqual(['ws_abcdefgh12:g1:1', 'ws_abcdefgh12:g1:2']);
    expect(host.journal.sourceHeads('ws_abcdefgh12')).toEqual({ g1: 2 });
    workspaces.close();
  });
});
