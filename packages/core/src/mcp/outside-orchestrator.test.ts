import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import type { Thread } from '../types/thread.js';
import { createClippedMcpServer } from './wrap-mcp-tools.js';
import {
  OutsideOrchestrator,
  outsideHostLabel,
  registerOutsideOrchestratorTools,
  type OutsideOrchestratorDeps,
} from './outside-orchestrator.js';

function store(initial: Partial<Thread>[] = []) {
  const threads = new Map<string, Thread>();
  let n = 0;
  const put = (t: Partial<Thread>) =>
    threads.set(t.id!, {
      title: t.id, status: 'idle', sourceType: 'branch', sourceRef: 'main', repoPath: '/repo', worktreePath: `/wt/${t.id}`,
      parentThreadId: null, queue: [], queueAttachments: [], messages: [], agent: 'claude', createdAt: '2026-12-01T00:00:00Z',
      ...t,
    } as Thread);
  for (const t of initial) put(t);
  const notes: Array<{ fromId: string; to: string; message: string }> = [];
  const alive = new Set<number>();
  const deps = (over: Partial<OutsideOrchestratorDeps> = {}): OutsideOrchestratorDeps => ({
    getThread: (id) => threads.get(id),
    getThreads: (archived) => [...threads.values()].filter((t) => archived || t.status !== 'archived'),
    createChat: (opts) => {
      const id = `orch-${++n}`;
      put({ id, title: opts.title ?? 'Nickname', sourceType: 'orchestration', repoPath: '__global__', sourceRef: opts.sourceRef, agent: opts.agent ?? 'claude' });
      return threads.get(id)!;
    },
    update: (id, patch) => {
      const t = threads.get(id);
      if (t) threads.set(id, { ...t, ...patch });
    },
    withLock: (_id, fn) => fn(),
    archive: (id) => {
      const t = threads.get(id);
      if (t) threads.set(id, { ...t, status: 'archived' });
    },
    note: (input) => {
      notes.push(input);
      return { ok: true };
    },
    cap: () => 5,
    pidAlive: (pid) => alive.has(pid),
    clientName: () => 'claude-code',
    now: () => '2026-12-10T12:00:00Z',
    env: {},
    pid: 100,
    ...over,
  });
  return { threads, deps, notes, alive, put };
}

describe('outsideHostLabel', () => {
  it('names the app from the MCP client name', () => {
    expect(outsideHostLabel('claude-code')).toEqual({ label: 'Claude', agent: 'claude' });
    expect(outsideHostLabel('codex-mcp-client')).toEqual({ label: 'Codex', agent: 'codex' });
    expect(outsideHostLabel('zed')).toEqual({ label: 'zed' });
  });
});

describe('OutsideOrchestrator identity', () => {
  it('creates an orchestrator marked as run from the app, tied to the chat’s session id', () => {
    const s = store();
    const o = new OutsideOrchestrator(s.deps({ env: { CLAUDE_CODE_SESSION_ID: 'sess-A' } }));
    const r = o.claim({ goal: 'Ship the relay', title: 'Relay' });
    expect(r.ok).toBe(true);
    const t = s.threads.get(o.currentId()!)!;
    expect(t.sourceType).toBe('orchestration');
    expect(t.externalHost).toMatchObject({ label: 'Claude', client: 'claude-code', sessionKey: 'sess-A', pid: 100 });
  });

  it('a resumed Claude chat (same session id, new process) gets it back by itself', () => {
    const s = store();
    new OutsideOrchestrator(s.deps({ env: { CLAUDE_CODE_SESSION_ID: 'sess-A' } })).claim({ goal: 'g' });
    const resumed = new OutsideOrchestrator(s.deps({ env: { CLAUDE_CODE_SESSION_ID: 'sess-A' }, pid: 200 }));
    expect(resumed.currentId()).toBe('orch-1');
    expect(s.threads.get('orch-1')!.externalHost!.pid).toBe(200);
  });

  it('a forked chat (new session id) does not inherit it, and cannot take it without takeover, running or not', () => {
    const s = store();
    const first = new OutsideOrchestrator(s.deps({ env: { CLAUDE_CODE_SESSION_ID: 'sess-A' } }));
    first.claim({ goal: 'g' });
    s.alive.add(100);
    const fork = new OutsideOrchestrator(s.deps({ env: { CLAUDE_CODE_SESSION_ID: 'sess-B' }, pid: 300 }));
    expect(fork.currentId()).toBeUndefined();
    const refused = fork.claim({ id: 'orch-1' });
    expect(refused.ok).toBe(false);
    // Still refused once the first chat's process has exited: its chat id is the claim.
    s.alive.delete(100);
    expect(fork.claim({ id: 'orch-1' }).ok).toBe(false);
    expect(fork.claim({ id: 'orch-1', takeover: true }).ok).toBe(true);
    expect(fork.currentId()).toBe('orch-1');
    // The first chat is a viewer again.
    expect(first.currentId()).toBeUndefined();
  });

  it('an app with no chat id (Codex) reclaims by id after a restart, but not from a live other process', () => {
    const s = store();
    const before = new OutsideOrchestrator(s.deps({ clientName: () => 'codex-mcp-client', pid: 100 }));
    before.claim({ goal: 'g' });
    const after = new OutsideOrchestrator(s.deps({ clientName: () => 'codex-mcp-client', pid: 101 }));
    expect(after.currentId()).toBeUndefined();
    s.alive.add(100);
    expect(after.claim({ id: 'orch-1' }).ok).toBe(false);
    s.alive.delete(100);
    expect(after.claim({ id: 'orch-1' }).ok).toBe(true);
  });

  it('refuses to take on a Sideboard-run orchestrator', () => {
    const s = store([{ id: 'inside', sourceType: 'orchestration', repoPath: '__global__' }]);
    const o = new OutsideOrchestrator(s.deps());
    expect(o.claim({ id: 'inside' })).toMatchObject({ ok: false });
  });
});

describe('OutsideOrchestrator inbox', () => {
  it('hands over held wakes once, and says which identity a keyless connection acts as', async () => {
    const s = store();
    const o = new OutsideOrchestrator(s.deps({ clientName: () => 'codex-mcp-client' }));
    o.claim({ goal: 'g', title: 'Relay' });
    s.deps().update('orch-1', { queue: ['Login flow is blocked: which API?', 'From the person: also retries'], status: 'queued' });
    const text = (await o.takeInbox())!;
    expect(text).toContain('Held for Relay orchestrator');
    expect(text).toContain('1. Login flow is blocked: which API?');
    expect(text).toContain('2. From the person: also retries');
    expect(text).toContain('Calls on this connection act as Relay orchestrator (orch-1)');
    expect(s.threads.get('orch-1')!.queue).toEqual([]);
    expect(s.threads.get('orch-1')!.status).toBe('idle');
    const again = (await o.takeInbox())!;
    expect(again).not.toContain('Held for');
  });

  it('hands over at most a few held items per result and keeps the rest queued', async () => {
    const s = store();
    const o = new OutsideOrchestrator(s.deps({ env: { CLAUDE_CODE_SESSION_ID: 'sess-A' } }));
    o.claim({ goal: 'g', title: 'Relay' });
    const queue = Array.from({ length: 11 }, (_, i) => `wake ${i + 1}`);
    s.deps().update('orch-1', { queue, queueAttachments: queue.map(() => []) });
    const first = (await o.takeInbox())!;
    expect(first).toContain('8. wake 8');
    expect(first).not.toContain('wake 9');
    expect(first).toContain('3 more held');
    expect(s.threads.get('orch-1')!.queue).toEqual(['wake 9', 'wake 10', 'wake 11']);
    expect(s.threads.get('orch-1')!.queueAttachments).toHaveLength(3);
    const second = (await o.takeInbox())!;
    expect(second).toContain('1. wake 9');
    expect(second).not.toContain('more held');
    expect(s.threads.get('orch-1')!.queue).toEqual([]);
  });

  it('a Claude chat with nothing waiting gets nothing appended', async () => {
    const s = store();
    const o = new OutsideOrchestrator(s.deps({ env: { CLAUDE_CODE_SESSION_ID: 'sess-A' } }));
    o.claim({ goal: 'g' });
    expect(await o.takeInbox()).toBeNull();
  });
});

describe('run_as_orchestrator / hand_off_orchestrator over MCP', () => {
  async function connect(s: ReturnType<typeof store>, env: NodeJS.ProcessEnv) {
    let outside: OutsideOrchestrator | null = null;
    const server = createClippedMcpServer(async () => (outside ? outside.takeInbox() : null));
    const deps = s.deps({ env });
    outside = new OutsideOrchestrator(deps);
    registerOutsideOrchestratorTools(server, outside, deps);
    server.tool('ping', 'ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
    const client = new Client({ name: 'claude-code', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    return client;
  }
  const texts = (r: unknown) => (r as { content: Array<{ text: string }> }).content.map((c) => c.text);

  it('held wakes ride on the next tool result', async () => {
    const s = store();
    const client = await connect(s, { CLAUDE_CODE_SESSION_ID: 'sess-A' });
    const made = JSON.parse(texts(await client.callTool({ name: 'run_as_orchestrator', arguments: { goal: 'Ship the relay', title: 'Relay' } }))[0]!);
    expect(made).toMatchObject({ ok: true, runFrom: 'Claude', created: true });
    s.deps().update(made.id, { queue: ['Retry backoff finished: PR #12'] });
    const out = texts(await client.callTool({ name: 'ping', arguments: {} }));
    expect(out[0]).toBe('pong');
    expect(out[1]).toContain('Retry backoff finished: PR #12');
  });

  it('hand-off moves its workspaces to a Sideboard orchestrator, leaves a note, and archives it', async () => {
    const s = store([{ id: 'sb-orch', title: 'Reviews', sourceType: 'orchestration', repoPath: '__global__' }]);
    const client = await connect(s, { CLAUDE_CODE_SESSION_ID: 'sess-A' });
    const made = JSON.parse(texts(await client.callTool({ name: 'run_as_orchestrator', arguments: { goal: 'Ship the relay', title: 'Relay' } }))[0]!);
    s.put({ id: 'ws-1', title: 'Login flow', parentThreadId: made.id });
    s.put({ id: 'ws-2', title: 'Retry', parentThreadId: made.id });
    s.deps().update(made.id, { queue: ['Login flow is blocked'] });
    const res = JSON.parse(texts(await client.callTool({ name: 'hand_off_orchestrator', arguments: { id: made.id, to: 'sb-orch' } }))[0]!);
    expect(res.handedOff.map((c: { id: string }) => c.id).sort()).toEqual(['ws-1', 'ws-2']);
    expect(s.threads.get('ws-1')!.parentThreadId).toBe('sb-orch');
    expect(s.threads.get(made.id)!.status).toBe('archived');
    expect(s.notes[0]).toMatchObject({ fromId: made.id, to: 'sb-orch' });
    expect(s.notes[0]!.message).toContain('Still waiting for it: Login flow is blocked');
  });

  it('hand-off with no target leaves the workspaces unowned', async () => {
    const s = store();
    const client = await connect(s, {});
    const made = JSON.parse(texts(await client.callTool({ name: 'run_as_orchestrator', arguments: { goal: 'g' } }))[0]!);
    s.put({ id: 'ws-1', parentThreadId: made.id });
    await client.callTool({ name: 'hand_off_orchestrator', arguments: { id: made.id } });
    expect(s.threads.get('ws-1')!.parentThreadId).toBeNull();
  });

  it('refuses to hand off to another outside orchestrator or to a workspace', async () => {
    const s = store([{ id: 'ws-x', title: 'x' }]);
    const client = await connect(s, { CLAUDE_CODE_SESSION_ID: 'sess-A' });
    const made = JSON.parse(texts(await client.callTool({ name: 'run_as_orchestrator', arguments: { goal: 'g' } }))[0]!);
    const r = await client.callTool({ name: 'hand_off_orchestrator', arguments: { id: made.id, to: 'ws-x' } });
    expect(r.isError).toBe(true);
    vi.restoreAllMocks();
  });
});
