import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudClientSession } from './channel.js';
import { answerWorkspaceAsk, archiveCloudWorkspace, createCloudWorkspace, keepArchiveCopy, workspaceOp } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { HostWorkspaces } from './host/host-workspaces.js';
import { MacCloudAgent } from './mac-agent.js';
import { processCloudRows } from './mac-rows.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import type { CloudDigestFact } from './workspace-rows.js';
import { loadAppSettings, saveAppSettings } from '../store/app-settings.js';
import { readOrchestratorSync, writeOrchestratorSync } from '../store/orchestrator-sync-file.js';
import { writeFileSync } from 'node:fs';
import { withAppDataDir } from '../store/paths.js';
import { readThread, updateThread } from '../store/thread-store.js';

/**
 * Regressions for the S2 stack review of S2d (#603). Each fails on the code
 * before its fix. Findings 10 (workspace-store-commit.test.ts) and the
 * recovery findings (cloud-recover-review.test.ts) have their own files.
 */

const spec = (title = 'ws') => ({ project: '/a', repo: 'owner/repo', branch: 'main', title, harness: 'claude' as const });

describe('S2d review', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  let dataDir: string;
  const closers: (() => Promise<void>)[] = [];
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-s2d-review-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => {});
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function pool() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const p = await startPool(stack);
    closers.push(() => p.close());
    return { mac, phone, p, stack };
  }

  async function created(client: CloudClient, p: Awaited<ReturnType<typeof startPool>>) {
    const done = await createCloudWorkspace(client, spec());
    expect(done.view).toBe('applied');
    await until(() => p.hostFor(done.workspaceId!)?.connected ?? false, 10_000, 'workspace connected');
    return done.workspaceId!;
  }

  it('8. archive freezes the workspace before serving: a running turn is settled in the copy, and a later send is refused, never lost', async () => {
    const { mac, phone, p } = await pool();
    const id = await created(mac, p);
    // A turn that would run for two minutes.
    expect((await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'hold the line' })).view).toBe('applied');
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state === 'running', 10_000, 'turn running');
    expect((await archiveCloudWorkspace(phone, id)).view).toBe('applied');
    let kept: unknown[] = [];
    let sentDuring: { view: string; outcome?: Record<string, unknown> } | null = null;
    const done = await keepArchiveCopy(mac, id, async (records) => {
      kept = records;
      // Between the copy and its acknowledgement, the phone sends more work.
      sentDuring = await workspaceOp(phone, id, 'send', { chatId: 'c', text: 'one more thing' });
    });
    expect(done).toMatchObject({ kept: true, deleted: true });
    expect(sentDuring).toMatchObject({ view: 'refused', outcome: { reason: 'archiving' } });
    const turns = (kept as { chat: { turns: { state: string }[] } }[])[0]!.chat.turns;
    expect(turns.map((t) => t.state)).not.toContain('running');
    expect(JSON.stringify(kept)).not.toContain('one more thing');
    mac.close();
    phone.close();
  });

  it('9. a transcript past the 1 MiB frame cap is kept whole, in pages, and acknowledged by the hash of the whole copy', async () => {
    const { mac, p } = await pool();
    const id = await created(mac, p);
    await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'start' });
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    // About 3 MB of agent output, with quotes and non-ASCII that grow when escaped.
    const line = `"quoted" output — ünïcødé ${'x'.repeat(3000)}`;
    withAppDataDir(join(p.hostFor(id)!.opts.storeDir, 'app'), () => {
      const messages = Array.from({ length: 1000 }, (_, i) => ({ role: 'agent' as const, text: `${i} ${line}`, ts: new Date(i).toISOString() }));
      updateThread('c', { messages: [...readThread('c')!.messages, ...messages] });
    });
    expect((await archiveCloudWorkspace(mac, id)).view).toBe('applied');
    let kept: { transcript: { text: string }[] }[] = [];
    const done = await keepArchiveCopy(mac, id, async (records) => {
      kept = records as typeof kept;
    });
    expect(done).toMatchObject({ kept: true, deleted: true });
    expect(done.pages!).toBeGreaterThan(20);
    const lines = kept[0]!.transcript.filter((l) => l.text.endsWith(line));
    expect(lines).toHaveLength(1000);
    mac.close();
  });
  it('11. snapshot pages carry the rows as of their boundary, never a change made while later pages were paced out', async () => {
    const { mac, p } = await pool();
    for (let i = 0; i < 1500; i++) p.workspaces.journalRow(`ws_bulk${i}`, { title: `${'T'.repeat(180)}${i}`, machine: 'stopped' });
    const frames: Record<string, unknown>[] = [];
    let hook: ((m: Record<string, unknown> & { type: string }) => void) | null = null;
    Object.defineProperty(mac, 'journalPage', {
      get: () => hook,
      set: (fn) => {
        hook = fn
          ? (m) => {
              // After the first page, the host changes a row that a later page carries.
              if (m.type === 'snapshot-page' && !frames.some((f) => f.type === 'snapshot-page')) p.workspaces.journalRow('ws_bulk1499', { title: 'CHANGED AFTER THE BOUNDARY' });
              frames.push(m);
              fn(m);
            }
          : null;
      },
      configurable: true,
    });
    mac.state.cursor = null;
    expect((await mac.catchUp()).path).toBe('snapshot');
    const pages = frames.filter((f) => f.type === 'snapshot-page');
    expect(pages.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(pages)).not.toContain('CHANGED AFTER THE BOUNDARY');
    // The change arrives after the boundary, as a page entry.
    await mac.catchUp();
    expect(mac.state.rows!.ws_bulk1499!.title).toBe('CHANGED AFTER THE BOUNDARY');
    mac.close();
  });

  it('12. journal retention never erases an active row: rows come from the registry and the workspace too, for snapshots and workspace-row', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close());
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => a.host.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    const askId = a.host.raiseAsk('c', 'Still there?', ['yes']);
    // Retention drops every entry; then the host restarts its workspace view and the machine reconnects.
    stack.host.journal.dropBefore(stack.host.journal.head!.seq + 1);
    ws.workspaces.close();
    const restarted = new HostWorkspaces(stack.host);
    closers.push(async () => restarted.close());
    await a.stop();
    a.start();
    await until(() => (stack!.host.workspace!.rows().find((r) => r.workspaceId === a.workspaceId)?.asks[askId] ?? null) !== null, 10_000, 'row rebuilt');
    const row = stack.host.workspace!.rows().find((r) => r.workspaceId === a.workspaceId)!;
    expect(row).toMatchObject({ title: stack.host.machines.byWorkspace(a.workspaceId)!.title, machine: 'started', lifecycle: 'live' });
    expect(Object.keys(row.chats)).toEqual(['c']);
    // A fresh snapshot and a workspace-row read use the same rows.
    mac.state.cursor = null;
    expect((await mac.catchUp()).path).toBe('snapshot');
    expect(mac.state.rows![a.workspaceId]!.asks[askId]).toMatchObject({ header: 'Still there?', resolvedBy: null });
    const reply = await mac.request({ type: 'workspace-row', workspaceId: a.workspaceId }, ['workspace-row']);
    expect((reply.row as { chats: Record<string, unknown> }).chats.c).toBeDefined();
    mac.close();
  });

  it('13. catch-up is one at a time per client: a second caller joins the one in flight', async () => {
    const { mac, p } = await pool();
    for (let i = 0; i < 600; i++) p.workspaces.journalRow(`ws_bulk${i}`, { title: `t${i}`, machine: 'stopped' });
    const resumes: string[] = [];
    const seal = CloudClientSession.prototype.seal;
    vi.spyOn(CloudClientSession.prototype, 'seal').mockImplementation(function (this: CloudClientSession, message: object) {
      const type = (message as { type?: string }).type;
      if (type === 'resume' || type === 'snapshot') resumes.push(type);
      return seal.call(this, message);
    });
    const [one, two] = await Promise.all([mac.catchUp(), mac.catchUp()]);
    vi.restoreAllMocks();
    expect(one).toBe(two);
    expect(resumes.filter((t) => t === 'resume')).toHaveLength(1);
    mac.close();
  });

  it('15. with the preview switch off, the Mac does not poll rows, keep archive copies or answer cloud questions', async () => {
    const preview = (on: boolean) => {
      const s = loadAppSettings();
      saveAppSettings({ ...s, advanced: { ...s.advanced, cloudWorkspacesPreview: on } });
    };
    const agent = new MacCloudAgent({ relayUrl: 'ws://127.0.0.1:9', accountToken: '', dir: mkdtempSync(join(dataDir, 'mac-')) });
    const catchUp = vi.fn(async () => ({ path: 'pages', applied: 0 }));
    const fake = { role: 'owner', hold: false, catchUp, state: { rows: { ws_abcdefgh12: { workspaceId: 'ws_abcdefgh12', title: 't', machine: null, lifecycle: 'archiving', setup: null, chats: {}, asks: {}, sources: {}, outOfDate: false, updatedAt: 1 } }, digestQueue: [] }, save: () => {}, close: () => {}, request: vi.fn(async () => ({ type: 'held' })), device: { publicKey: 'me' } };
    (agent as unknown as { client: unknown }).client = fake;
    const rows = () => (agent as unknown as { rows(): Promise<void> }).rows();
    preview(false);
    await rows();
    expect(catchUp).not.toHaveBeenCalled();
    expect(fake.request).not.toHaveBeenCalled(); // no archive-fetch: no automatic archive copy
    expect(agent.cloudRows()).toEqual([]);
    expect(await agent.answerCloudAsk('ws_abcdefgh12', 'c', 'q', 'yes')).toMatchObject({ ok: false, reason: expect.stringMatching(/off/) });
    preview(true);
    await rows();
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(fake.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'archive-fetch' }), expect.anything(), expect.anything());
    agent.stop();
  });

  it('16. facts the Lead’s sidecar could not take stay queued: a failed write and the 100-event cap drop nothing', async () => {
    const facts = (n: number, from = 0): CloudDigestFact[] => Array.from({ length: n }, (_, i) => ({ id: `ws_abcdefgh12:g:${from + i + 1}`, workspaceId: 'ws_abcdefgh12', fact: 'turn completed' }));
    const client = { state: { rows: {}, digestQueue: facts(3) }, save: () => {}, request: vi.fn() };
    const dir = mkdtempSync(join(dataDir, 'mac-'));
    // The sidecar cannot be written: its directory's name is taken by a file.
    writeFileSync(join(dataDir, 'orchestrator-sync'), 'not a directory');
    await processCloudRows(client as never, { dir, leadId: () => 'lead-1' });
    expect(client.state.digestQueue.map((f) => f.id)).toEqual(facts(3).map((f) => f.id));
    rmSync(join(dataDir, 'orchestrator-sync'));
    // 150 facts: 100 go to the sidecar, 50 wait in the queue; after the Lead's digest takes them, the rest follow.
    client.state.digestQueue = facts(150);
    await processCloudRows(client as never, { dir, leadId: () => 'lead-1' });
    expect(readOrchestratorSync('lead-1').events.filter((e) => e.kind === 'cloud')).toHaveLength(100);
    expect(client.state.digestQueue.map((f) => f.id)).toEqual(facts(50, 100).map((f) => f.id));
    writeOrchestratorSync('lead-1', { ...readOrchestratorSync('lead-1'), events: [] });
    await processCloudRows(client as never, { dir, leadId: () => 'lead-1' });
    expect(client.state.digestQueue).toEqual([]);
    expect(readOrchestratorSync('lead-1').events.map((e) => e.id)).toEqual(facts(50, 100).map((f) => f.id));
  });
  it('follow-up 3. a held pool forwards no new work, even to a machine already connected; Stop still goes through', async () => {
    const { mac, p } = await pool();
    const id = await created(mac, p);
    expect((await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'hold the line' })).view).toBe('applied');
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state === 'running', 10_000, 'turn running');
    // Held, as while deploy --recover's adoption is pending: the machine is connected, the pool is not ready.
    p.pool.ready = false;
    const sent = await workspaceOp(mac, id, 'send', { chatId: 'c2', text: 'more work' });
    expect(sent).toMatchObject({ view: 'refused', outcome: { reason: expect.stringMatching(/reconciling/) } });
    expect(p.hostFor(id)!.store.chat('c2')).toBeNull();
    const turnId = p.hostFor(id)!.store.chat('c')!.turns.at(-1)!.turnId;
    expect((await workspaceOp(mac, id, 'stop', { chatId: 'c', turnId })).view).toBe('applied');
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state !== 'running', 10_000, 'turn stopped');
    mac.close();
  });

  it('follow-up 8. Stop works while an archive waits for a device: the running turn stops before any copy is fetched', async () => {
    const { mac, p } = await pool();
    const id = await created(mac, p);
    expect((await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'hold the line' })).view).toBe('applied');
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state === 'running', 10_000, 'turn running');
    expect((await archiveCloudWorkspace(mac, id)).view).toBe('applied');
    const turnId = p.hostFor(id)!.store.chat('c')!.turns.at(-1)!.turnId;
    expect((await workspaceOp(mac, id, 'stop', { chatId: 'c', turnId })).view).toBe('applied');
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state !== 'running', 10_000, 'turn stopped');
    // New work stays refused while archiving.
    expect(await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'more' })).toMatchObject({ view: 'refused', outcome: { reason: 'archiving' } });
    mac.close();
  });

  it('follow-up 12. a question restored after journal retention and then answered shows as answered on the host', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close());
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => a.host.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    const askId = a.host.raiseAsk('c', 'Ship?', ['yes', 'no']);
    stack.host.journal.dropBefore(stack.host.journal.head!.seq + 1);
    ws.workspaces.close();
    const restarted = new HostWorkspaces(stack.host);
    closers.push(async () => restarted.close());
    await a.stop();
    a.start();
    const hostAsk = () => stack!.host.workspace!.rows().find((r) => r.workspaceId === a.workspaceId)?.asks[askId];
    await until(() => hostAsk() !== undefined, 10_000, 'question restored');
    expect(hostAsk()).toMatchObject({ header: 'Ship?', resolvedBy: null });
    expect((await answerWorkspaceAsk(mac, a.workspaceId, 'c', askId, 'yes')).view).toBe('applied');
    await until(() => (hostAsk()?.resolvedBy ?? null) !== null, 5000, 'answer on the host row');
    expect(hostAsk()).toMatchObject({ header: 'Ship?', resolvedBy: mac.device.publicKey, answer: 'yes' });
    mac.close();
  });
});
