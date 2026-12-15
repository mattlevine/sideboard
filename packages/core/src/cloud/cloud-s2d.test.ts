import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudClientSession } from './channel.js';
import { answerWorkspaceAsk, archiveCloudWorkspace, createCloudWorkspace, keepArchiveCopy, resumeSession, workspaceOp } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { PAGE_BYTES } from './host/host-journal.js';
import { archivePath, processCloudRows } from './mac-rows.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { answeredText, visibleRows, type CloudRow } from './workspace-rows.js';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { readOrchestratorSync } from '../store/orchestrator-sync.js';
import { MAX_DIGEST_LINES, peekSyncDigest } from '../orchestrator/sync-digest.js';
import type { Thread } from '../types/thread.js';

/**
 * S2d: catch-up and recovery's client half (docs/system/self-hosted-cloud.md
 * §18.1–18.5, checks 32, 33, 35 and 38). A real relay and cloud host, the
 * shared client library, real single-workspace hosts. No real Fly account.
 */

const spec = (title = 'ws') => ({ project: '/a', repo: 'owner/repo', branch: 'main', title, harness: 'claude' as const });
const comparable = (r: CloudRow | undefined) => r && { title: r.title, machine: r.machine, lifecycle: r.lifecycle, chats: r.chats, asks: r.asks };

function lead(title = 'Lead'): Thread {
  const t = { ...createEmptyThread({ title, sourceType: 'orchestration', sourceRef: title, branchName: 'global', worktreePath: '/tmp/global', repoPath: GLOBAL_WORKSPACE_ID, agent: 'claude' }), status: 'idle' as const };
  writeThread(t);
  return readThread(t.id)!;
}

describe('S2d: cloud rows on clients', { timeout: 30_000 }, () => {
  let stack: CloudStack | undefined;
  let dataDir: string;
  const closers: (() => Promise<void>)[] = [];
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-s2d-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => {});
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function setup() {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const ws = await startWorkspaces(stack);
    closers.push(() => ws.close());
    const a = await ws.machine({ project: '/a' });
    a.start();
    await until(() => a.host.connected, 5000, 'connected');
    return { mac, phone, ws, a, stack };
  }

  it('after an offline stretch the Mac’s rows match the host within 10 s, show "Answered on your phone", and the Lead hears each fact once, structured, within 12 lines (S2 check 32)', async () => {
    const { mac, phone, a, stack } = await setup();
    await mac.catchUp();
    mac.close();
    // Offline: the phone runs a turn and answers the workspace's question.
    expect((await workspaceOp(phone, a.workspaceId, 'send', { chatId: 'c', text: 'secret prompt text' })).view).toBe('applied');
    await until(() => a.host.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    const askId = a.host.raiseAsk('c', 'Ship the private plan?', ['yes', 'no']);
    expect((await answerWorkspaceAsk(phone, a.workspaceId, 'c', askId, 'yes')).view).toBe('applied');
    const theLead = lead();
    const dir = mkdtempSync(join(dataDir, 'mac-'));
    const started = Date.now();
    await resumeSession(mac);
    await processCloudRows(mac, { dir, leadId: () => theLead.id });
    expect(Date.now() - started).toBeLessThan(10_000);
    const host = stack.host.workspace!.rows().find((r) => r.workspaceId === a.workspaceId);
    expect(comparable(mac.state.rows?.[a.workspaceId])).toEqual(comparable(host));
    const ask = mac.state.rows![a.workspaceId]!.asks[askId]!;
    expect(answeredText(ask, { [phone.device.publicKey]: 'Phone' }, mac.device.publicKey, () => '10:42')).toBe('Answered on your phone at 10:42: yes');
    // Each fact once, by source id: a second pass and a re-applied page add nothing.
    const events = () => readOrchestratorSync(theLead.id).events.filter((e) => e.kind === 'cloud');
    const first = events().length;
    expect(first).toBeGreaterThanOrEqual(2);
    mac.state.cursor = null;
    await mac.catchUp();
    await processCloudRows(mac, { dir, leadId: () => theLead.id });
    expect(events().length).toBe(first);
    const block = peekSyncDigest(readThread(theLead.id)!).block!;
    const lines = block.split('\n');
    expect(lines.length).toBeLessThanOrEqual(MAX_DIGEST_LINES + 1);
    const mine = lines.filter((l) => l.includes(a.workspaceId));
    expect(mine).toEqual([`- Cloud workspace \`${a.workspaceId}\` — turn completed; waits on the person`]);
    // Structured only: no prompt, reply, title or question text reaches the Lead.
    expect(block).not.toMatch(/secret prompt|private plan|Test workspace/);
    mac.close();
    phone.close();
  });

  it('the phone and the desktop answer one ask within 1 s: exactly one commits, the other gets "already answered" (S2 check 35)', async () => {
    const { mac, phone, a } = await setup();
    const askId = a.host.raiseAsk('c', 'Merge?', ['yes', 'no']);
    const [fromMac, fromPhone] = await Promise.all([answerWorkspaceAsk(mac, a.workspaceId, 'c', askId, 'no'), new Promise((r) => setTimeout(r, 200)).then(() => answerWorkspaceAsk(phone, a.workspaceId, 'c', askId, 'yes'))]);
    const results = [fromMac, fromPhone];
    expect(results.filter((r) => r.view === 'applied')).toHaveLength(1);
    const loser = results.find((r) => r.view !== 'applied')!;
    expect(loser.view).toBe('refused');
    expect(loser.outcome).toMatchObject({ reason: 'already answered' });
    const winner = results.find((r) => r.view === 'applied')!;
    expect(a.host.store.ask(askId)).toMatchObject({ state: 'answered', answer: winner.outcome!.answer });
    // A retry of the winner returns its receipt, not a second commit.
    const again = await answerWorkspaceAsk(results[0] === winner ? mac : phone, a.workspaceId, 'c', askId, 'no');
    expect(again.view).toBe('refused');
    mac.close();
    phone.close();
  });

  it('refetches a row whose workspace restarted (a new wgen), so a gap never stays on the board (S2 check 33)', async () => {
    const { mac, a } = await setup();
    await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c', text: 'one' });
    await until(() => a.host.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    await mac.catchUp();
    mac.close();
    // The machine restarts: a new wgen. Its first event is not seq 1 of a generation the client knew.
    await a.stop();
    a.start();
    await until(() => a.host.connected, 5000, 'reconnected');
    a.host.raiseAsk('c', 'After restart?', []);
    await resumeSession(mac);
    const row = mac.state.rows![a.workspaceId]!;
    await processCloudRows(mac, { dir: mkdtempSync(join(dataDir, 'mac-')), leadId: () => null });
    expect(mac.state.rows![a.workspaceId]!.outOfDate).toBe(false);
    expect(Object.keys(mac.state.rows![a.workspaceId]!.sources).length).toBeGreaterThanOrEqual(Object.keys(row.sources).length);
    mac.close();
  });
});

describe('S2d: archive during catch-up, pacing, and the snapshot cap', { timeout: 30_000 }, () => {
  let stack: CloudStack | undefined;
  let dataDir: string;
  const closers: (() => Promise<void>)[] = [];
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-s2d-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => {});
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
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

  async function created(client: CloudClient, p: Awaited<ReturnType<typeof startPool>>, title: string) {
    const done = await createCloudWorkspace(client, spec(title));
    expect(done.view).toBe('applied');
    const id = done.workspaceId!;
    await until(() => p.hostFor(id)?.connected ?? false, 10_000, 'workspace connected');
    return id;
  }

  it('a workspace archived in the middle of a multi-page catch-up leaves the board; the phone’s operations answer within 1 s while the Mac catches up (S2 check 33)', async () => {
    const { mac, phone, p, stack } = await pool();
    const gone = await created(phone, p, 'gone');
    const other = await created(phone, p, 'other');
    await mac.catchUp();
    mac.close();
    for (let i = 0; i < 1200; i++) stack.host.audit('bulk-before', { i });
    expect((await archiveCloudWorkspace(phone, gone)).view).toBe('applied');
    const kept = await keepArchiveCopy(phone, gone, async () => {});
    expect(kept).toMatchObject({ kept: true, deleted: true });
    for (let i = 0; i < 1200; i++) stack.host.audit('bulk-after', { i });
    // The Mac catches up (paced: 4 pages a second) while the phone works.
    await mac.connect();
    await mac.openSession();
    const catching = mac.catchUp();
    const t0 = Date.now();
    const sent = await workspaceOp(phone, other, 'send', { chatId: 'c', text: 'during the catch-up' });
    const phoneMs = Date.now() - t0;
    const result = await catching;
    expect(sent.view).toBe('applied');
    expect(phoneMs).toBeLessThan(1000);
    expect(result).toMatchObject({ path: 'pages' });
    expect((result as { applied: number }).applied).toBeGreaterThan(1000);
    expect(mac.state.rows![gone]!.lifecycle).toBe('archived');
    expect(visibleRows(mac.state.rows!).map((r) => r.workspaceId)).toEqual([other]);
    mac.close();
    phone.close();
  });

  it('snapshot pages with workspace rows stay under the byte cap (S2 check 33)', async () => {
    const { mac, p } = await pool();
    // 1500 rows with long titles (journaled as the host journals a row): several pages.
    for (let i = 0; i < 1500; i++) p.workspaces.journalRow(`ws_bulk${i}`, { title: `${'T'.repeat(180)}${i}`, machine: 'stopped' });
    const frames: Record<string, unknown>[] = [];
    let hook: ((m: Record<string, unknown> & { type: string }) => void) | null = null;
    Object.defineProperty(mac, 'journalPage', {
      get: () => hook,
      set: (fn) => {
        hook = fn ? (m) => (frames.push(m), fn(m)) : null;
      },
      configurable: true,
    });
    mac.state.cursor = null;
    expect((await mac.catchUp()).path).toBe('snapshot');
    const pages = frames.filter((f) => f.type === 'snapshot-page');
    expect(pages.length).toBeGreaterThanOrEqual(2);
    for (const page of pages) expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(PAGE_BYTES + 4096);
    expect(Object.keys(mac.state.rows!).filter((k) => k.startsWith('ws_bulk'))).toHaveLength(1500);
    mac.close();
  });

  it('archive with no device online keeps the volume and waits in Needs you; a device’s durable copy, then its acknowledgement, deletes it (S2 check 38)', async () => {
    const { mac, phone, p, stack } = await pool();
    const id = await created(mac, p, 'keep me');
    await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'the work' });
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    mac.close();
    expect((await archiveCloudWorkspace(phone, id)).view).toBe('applied');
    phone.close();
    // No device online: the machine and the volume stay, and the card waits.
    await new Promise((r) => setTimeout(r, 500));
    const row = stack.host.machines.byWorkspace(id)!;
    expect(row.state).not.toBe('archived');
    expect((await p.fly.listVolumes(p.app)).some((v) => v.id === row.volumeId)).toBe(true);
    expect(stack.host.journal.openAsks().some((a) => a.body.askId === `archive-${id}` && (a.body.fields as { title?: string }).title === 'Waiting for a device to keep a copy')).toBe(true);
    // A device comes online: it keeps the copy durably, then acknowledges it.
    await resumeSession(mac);
    const dir = mkdtempSync(join(dataDir, 'mac-'));
    const done = await processCloudRows(mac, { dir, leadId: () => null });
    expect(done.archived).toEqual([id]);
    const copy = JSON.parse(readFileSync(archivePath(dir, id), 'utf8'));
    expect(statSync(archivePath(dir, id)).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(copy.records)).toContain('the work');
    expect(stack.host.machines.byWorkspace(id)?.state ?? 'archived').toBe('archived');
    expect((await p.fly.listVolumes(p.app)).some((v) => v.id === row.volumeId)).toBe(false);
    mac.close();
  });

  it('a copy the device failed to store is never acknowledged, and the volume stays (S2 check 38)', async () => {
    const { mac, p, stack } = await pool();
    const id = await created(mac, p, 'keep me');
    expect((await archiveCloudWorkspace(mac, id)).view).toBe('applied');
    const kept = await keepArchiveCopy(mac, id, async () => {
      throw new Error('disk full');
    }).catch((e: Error) => e.message);
    expect(kept).toBe('disk full');
    const row = stack.host.machines.byWorkspace(id)!;
    expect((await p.fly.listVolumes(p.app)).some((v) => v.id === row.volumeId)).toBe(true);
    mac.close();
  });
});

describe('S2d: local workspaces stay local (S2 check 38)', { timeout: 30_000 }, () => {
  let stack: CloudStack | undefined;
  let dataDir: string;
  const closers: (() => Promise<void>)[] = [];
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-s2d-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });
  afterEach(async () => {
    for (const c of closers.splice(0)) await c().catch(() => {});
    await stack?.close();
    stack = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('a canary in a Mac-local workspace’s chat and files has 0 hits in every client frame to the cloud host and on its volumes, through catch-up, the Lead’s digest, asks and archive (S2 check 38)', async () => {
    const mark = canary();
    // A Mac-local workspace: its chat (title, messages) and a file in its worktree carry the canary.
    const worktree = mkdtempSync(join(dataDir, 'wt-'));
    writeFileSync(join(worktree, 'notes.md'), `local only ${mark}\n`);
    const theLead = lead();
    const local = { ...createEmptyThread({ title: `Local ${mark}`, sourceType: 'branch', sourceRef: 'main', branchName: 'thread/local', worktreePath: worktree, repoPath: '/repo', agent: 'claude' }), parentId: theLead.id, messages: [{ role: 'user' as const, text: `do it ${mark}`, ts: new Date().toISOString() }] } as Thread;
    writeThread(local);
    // Every plaintext frame a client seals for the cloud host.
    const frames: string[] = [];
    const seal = CloudClientSession.prototype.seal;
    vi.spyOn(CloudClientSession.prototype, 'seal').mockImplementation(function (this: CloudClientSession, message: object) {
      frames.push(JSON.stringify(message));
      return seal.call(this, message);
    });
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    const p = await startPool(stack);
    closers.push(() => p.close());
    // The first catch-up is a snapshot (rows, no facts); what follows arrives as pages, with facts for the Lead.
    await mac.catchUp();
    const done = await createCloudWorkspace(mac, spec('cloud'));
    const id = done.workspaceId!;
    await until(() => p.hostFor(id)?.connected ?? false, 10_000, 'connected');
    await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'cloud work' });
    await until(() => p.hostFor(id)?.store.chat('c')?.turns.at(-1)?.state === 'done', 10_000, 'turn done');
    const askId = p.hostFor(id)!.raiseAsk('c', 'Go?', ['yes']);
    await answerWorkspaceAsk(phone, id, 'c', askId, 'yes');
    const dir = mkdtempSync(join(dataDir, 'mac-'));
    await mac.catchUp();
    await processCloudRows(mac, { dir, leadId: () => theLead.id });
    expect(peekSyncDigest(readThread(theLead.id)!).block ?? '').toContain(id);
    expect((await archiveCloudWorkspace(mac, id)).view).toBe('applied');
    await mac.catchUp();
    expect((await processCloudRows(mac, { dir, leadId: () => theLead.id })).archived).toEqual([id]);
    expect(existsSync(archivePath(dir, id))).toBe(true);
    expect(frames.length).toBeGreaterThan(10);
    expect(frames.filter((f) => f.includes(mark))).toEqual([]);
    // Nor on any volume: the cloud host's data and the workspace's.
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const path = join(d, f);
        if (statSync(path).isDirectory()) walk(path);
        else if (readFileSync(path).includes(mark)) hits.push(path);
      }
    };
    walk(stack.dataDir);
    walk(p.root);
    expect(hits).toEqual([]);
    mac.close();
    phone.close();
  });
});

