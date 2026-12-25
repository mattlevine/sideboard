import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextAuditEntry, type AuditEntry } from './audit-log.js';
import type { AuditLimits } from './host/audit-store.js';
import { corruptAuditSeqs } from './host/host-audit-ops.js';
import { HostJournal } from './host/host-journal.js';
import { CloudHostStore } from './host/host-store.js';
import { MAX_TARGETS, REFUSAL_BURST, RefusalLog } from './host/refusal-log.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { startGithubEnv, type GithubEnv } from './testing/github-env.js';
import { resumeSession } from './client/client-flows.js';
import { approveAsOwner } from './testing/flows.js';

/** Small caps, so a few thousand records fill them. */
const SMALL: AuditLimits = { segmentBytes: 8 * 1024, maxBytes: 64 * 1024, spineMaxBytes: 32 * 1024 };

const dirs: string[] = [];
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-bounds-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const key = randomBytes(32);
const open = (dir: string, limits = SMALL) => new CloudHostStore(dir, key, { auditLimits: limits });

/** Append `count` records, seq `n` at time `n`. */
function fill(store: CloudHostStore, count: number): AuditEntry {
  let last = store.auditLog.last();
  let entry!: AuditEntry;
  for (let i = 0; i < count; i++) {
    const n = (last?.seq ?? 0) + 1;
    entry = store.appendAudit(last, 'ws-dns-refused', { name: `name-${n}.example.com`, count: 1 }, n);
    last = entry;
  }
  store.flushAudit();
  return entry;
}

const filesBytes = (dir: string, kind: 'body' | 'spine') => {
  const active = join(dir, kind === 'body' ? 'audit.jsonl' : 'audit-spine.jsonl');
  const sealed = join(dir, 'audit-segments');
  const paths = [active, ...(existsSync(sealed) ? readdirSync(sealed).filter((f) => f.startsWith(kind)).map((f) => join(sealed, f)) : [])];
  return paths.filter((p) => existsSync(p)).map((p) => statSync(p).size);
};
const total = (sizes: number[]) => sizes.reduce((a, b) => a + b, 0);

/** What holds after any amount of writing: within the caps, every record accounted for, chain clean. */
function expectBounded(dir: string, store: CloudHostStore, written: number): void {
  expect(total(filesBytes(dir, 'body'))).toBeLessThanOrEqual(SMALL.maxBytes);
  // Spine past its own cap is only what retained bodies need.
  expect(total(filesBytes(dir, 'spine'))).toBeLessThanOrEqual(SMALL.spineMaxBytes + SMALL.segmentBytes);
  for (const size of [...filesBytes(dir, 'body'), ...filesBytes(dir, 'spine')]) expect(size).toBeLessThanOrEqual(SMALL.segmentBytes);
  const kept = store.audit();
  const dropped = store.auditLog.dropped()!;
  expect(kept[kept.length - 1]!.seq).toBe(written);
  expect(dropped.records).toBe(kept[0]!.seq - 1);
  expect(dropped.records + kept.length).toBe(written);
  expect(dropped).toMatchObject({ fromTime: 1, toTime: dropped.throughSeq, throughSeq: kept[0]!.seq - 1, throughHash: kept[0]!.prev });
  expect(store.auditLog.check(corruptAuditSeqs).bad).toEqual([]);
  expect(corruptAuditSeqs(kept, store.auditSpine())).toEqual([]);
}

// Small segments mean an fsync every few dozen records: seconds under a full parallel run.
describe('bounded audit log on disk', { timeout: 30_000 }, () => {
  it('holds the disk cap under a flood and records how many records went, and from when', () => {
    const dir = tmp();
    const store = open(dir);
    fill(store, 2000);
    expectBounded(dir, store, 2000);
    const note = store.auditLog.takeDropNote()!;
    expect(note).toMatchObject({ fromSeq: 1, fromTime: 1, records: note.toSeq, totalRecords: note.toSeq, toTime: note.toSeq });
    expect(store.auditLog.takeDropNote()).toBeNull();
    // A restart keeps the count and adds to it, never counting a record twice.
    const before = store.auditLog.dropped()!;
    const again = open(dir);
    expect(again.auditLog.repairs).toEqual([]);
    expect(again.auditLog.dropped()).toEqual(before);
    fill(again, 2000);
    expectBounded(dir, again, 4000);
    expect(again.auditLog.dropped()!.records).toBeGreaterThan(before.records);
  });

  it('counts a segment once when a crash left it on disk after its drop was recorded', () => {
    const dir = tmp();
    const store = open(dir);
    fill(store, 2000);
    const oldest = readdirSync(join(dir, 'audit-segments')).filter((f) => f.startsWith('body')).sort()[0]!;
    const saved = join(tmp(), oldest);
    cpSync(join(dir, 'audit-segments', oldest), saved);
    fill(store, 500);
    expect(existsSync(join(dir, 'audit-segments', oldest))).toBe(false);
    cpSync(saved, join(dir, 'audit-segments', oldest));
    const again = open(dir);
    expectBounded(dir, again, 2500);
  });

  for (const spine of [true, false]) {
    it(`splits a huge log from before segments at boot${spine ? '' : ', one with no spine yet'}`, () => {
      const dir = tmp();
      let last: AuditEntry | null = null;
      let bodies = '';
      let rows = '';
      for (let i = 1; i <= 2000; i++) {
        last = nextAuditEntry(last, 'ws-dns-refused', { name: `name-${i}.example.com`, count: 1 }, i);
        bodies += `${JSON.stringify(last)}\n`;
        rows += `${last.seq} ${last.hash}\n`;
      }
      appendFileSync(join(dir, 'audit.jsonl'), `${bodies}{"seq":`);
      if (spine) appendFileSync(join(dir, 'audit-spine.jsonl'), rows);
      const store = open(dir);
      expect(store.auditLog.repairs).toEqual(['torn-body']);
      expectBounded(dir, store, 2000);
      expect(store.auditLog.last()).toEqual({ seq: 2000, hash: last!.hash });
      fill(store, 1);
      expectBounded(dir, store, 2001);
    });
  }
});

describe('bounded journal', { timeout: 30_000 }, () => {
  const LIMITS = { entries: 100, bytes: 1024 * 1024 };

  it('holds its caps under a flood, keeps an open approval, and loads a larger journal within them', () => {
    const dir = tmp();
    const big = new HostJournal(dir, Date.now);
    big.append('ask', { askId: 'open-card' });
    for (let i = 0; i < 1000; i++) big.append('audit', { seq: i });
    const head = big.head!;
    const journal = new HostJournal(dir, Date.now, LIMITS);
    expect(journal.all().length).toBeLessThanOrEqual(LIMITS.entries);
    expect(journal.head!.seq).toBeGreaterThanOrEqual(head.seq);
    journal.append('ask', { askId: 'second-card' });
    for (let i = 0; i < 1000; i++) journal.append('audit', { seq: i });
    expect(journal.all().length).toBeLessThanOrEqual(LIMITS.entries);
    expect(journal.openAsks().map((a) => a.body.askId)).toContain('second-card');
    const reloaded = new HostJournal(dir, Date.now, LIMITS);
    expect(reloaded.all()).toEqual(journal.all());
    expect(statSync(join(dir, 'journal.jsonl')).size).toBeLessThan(LIMITS.entries * 500);
  });
});

describe('a flood on a running host', () => {
  let stack: CloudStack;
  afterEach(async () => {
    const open = stack;
    stack = undefined as unknown as CloudStack;
    await open?.close();
  });

  const flood = (n: number) => {
    for (let i = 0; i < n; i++) stack.host.audit('ws-dns-refused', { name: `flood-${i}.example.com` });
  };
  const events = (name: string) => stack.host.store.audit().filter((e) => e.event === name);

  for (const [spineMaxBytes, spineKept] of [
    [1024 * 1024, 'spine still reaches the device'],
    [SMALL.spineMaxBytes, 'spine no longer reaches the device'],
  ] as const) {
    it(`gives a device that was away a gap, not a break (${spineKept}), and names the loss at every boot`, async () => {
      stack = await startCloudStack();
      const auditLimits = { ...SMALL, spineMaxBytes };
      await stack.startHost({ auditLimits });
      await until(() => stack.host.relayMerged, 5000, 'merged');
      const { mac } = await approveAsOwner(stack);
      await mac.continueAudit();
      const tip = mac.state.auditTip!;
      mac.close();
      flood(3000);
      expect(events('audit-records-dropped').length).toBeGreaterThan(0);
      // The journal takes one pointer a second past its burst, not one for each record.
      expect(stack.host.journal.head!.seq).toBeLessThan(2500);
      await resumeSession(mac);
      expect(mac.state.auditBreak).toBeNull();
      const firstHeld = stack.host.store.audit()[0]!.seq;
      expect(mac.state.auditGaps[0]!.fromSeq).toBe(tip.seq + 1);
      expect(mac.state.auditTip).toEqual(stack.host.auditHead);
      expect(firstHeld).toBeGreaterThan(tip.seq);
      mac.close();
      await stack.startHost({ auditLimits });
      await until(() => stack.host.relayMerged, 5000, 'restarted');
      const boot = events('boot').at(-1)!;
      expect(boot.data.auditRecordsDropped).toBe(stack.host.store.auditLog.dropped()!.records);
      expect(events('audit-corrupt-found')).toEqual([]);
      await resumeSession(mac);
      expect(mac.state.auditBreak).toBeNull();
    }, 30_000);
  }

  it('records a burst of refused requests, then counts the rest', async () => {
    stack = await startCloudStack();
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    const { port } = await stack.host.router.listen({ port: 0, host: '127.0.0.1' });
    const agent = new https.Agent({ keepAlive: true, rejectUnauthorized: false });
    const get = (path: string) =>
      new Promise<number>((resolve, reject) => {
        https.get({ host: '127.0.0.1', port, path, agent }, (res) => resolve((res.resume(), res.statusCode!))).on('error', reject);
      });
    const sent = REFUSAL_BURST + 300;
    for (let i = 0; i < sent; i++) expect(await get(`/nowhere/${i}`)).toBe(404);
    agent.destroy();
    const recorded = events('router-refused').length;
    expect(recorded).toBeGreaterThanOrEqual(REFUSAL_BURST);
    expect(recorded).toBeLessThan(REFUSAL_BURST + 60);
    stack.host.router.refusals.report();
    const [held] = events('refusals-not-recorded');
    expect(held!.data).toMatchObject({ source: 'peer:127.0.0.1', first: 'router-refused', reason: 'no such route', count: sent - recorded });
  }, 30_000);
});

describe('review of #698', { timeout: 30_000 }, () => {
  it('a rotate that keeps part of a sealed segment leaves no false break, even if a crash cut it short', () => {
    const dir = tmp();
    const store = open(dir);
    fill(store, 400);
    const sealed = () => readdirSync(join(dir, 'audit-segments')).filter((f) => f.startsWith('body')).sort();
    const [first, second] = sealed();
    const firstSeq = Number(/(\d{16})/.exec(first!)![1]);
    const secondSeq = Number(/(\d{16})/.exec(second!)![1]);
    // Inside the oldest sealed segment.
    const cut = firstSeq + Math.floor((secondSeq - firstSeq) / 2);
    store.rotateAudit(cut);
    expect(store.audit()[0]!.seq).toBe(cut);
    expect(sealed()[0]).toBe(`body-${String(cut).padStart(16, '0')}.jsonl`);
    expect(store.auditLog.check(corruptAuditSeqs).bad).toEqual([]);
    expect(open(dir).auditLog.check(corruptAuditSeqs).bad).toEqual([]);
    // A crash after the rename and before the rewrite: the name is ahead of the first record.
    const ahead = `body-${String(secondSeq - 1).padStart(16, '0')}.jsonl`;
    renameSync(join(dir, 'audit-segments', sealed()[0]!), join(dir, 'audit-segments', ahead));
    const again = open(dir);
    expect(again.auditLog.check(corruptAuditSeqs).bad).toEqual([]);
    expect(again.auditLog.after(cut - 1, 5)[0]!.seq).toBe(cut);
  });

  it('splits all of an old spine at boot, so small records never leave a spine file larger than a segment', () => {
    const dir = tmp();
    // Small records: the 64 KiB of bodies kept need more spine than this cap allows.
    const limits: AuditLimits = { ...SMALL, spineMaxBytes: 8 * 1024 };
    let last: AuditEntry | null = null;
    let bodies = '';
    let rows = '';
    for (let i = 1; i <= 3000; i++) {
      last = nextAuditEntry(last, 'x', {}, i);
      bodies += `${JSON.stringify(last)}\n`;
      rows += `${last.seq} ${last.hash}\n`;
    }
    appendFileSync(join(dir, 'audit.jsonl'), bodies);
    appendFileSync(join(dir, 'audit-spine.jsonl'), rows);
    const store = open(dir, limits);
    for (const size of [...filesBytes(dir, 'body'), ...filesBytes(dir, 'spine')]) expect(size).toBeLessThanOrEqual(SMALL.segmentBytes);
    expect(store.auditLog.check(corruptAuditSeqs).bad).toEqual([]);
    expect(store.auditLog.dropped()!.records + store.audit().length).toBe(3000);
  });

  it('gives a refused write a budget apart from the cheap refusals, and each MCP outcome its own', () => {
    const recorded: { event: string; data: Record<string, unknown> }[] = [];
    const log = new RefusalLog((event, data) => recorded.push({ event, data }), () => 0);
    for (let i = 0; i <= REFUSAL_BURST; i++) log.record('workspace:ws', 'mcp-call', { outcome: 'refused-tool-list', tool: `t${i}` }, { kind: 'refused-tool-list' });
    log.record('workspace:ws', 'mcp-call', { outcome: 'refused-invalid', tool: 'other' }, { kind: 'refused-invalid' });
    log.record('workspace:ws', 'mcp-call', { outcome: 'refused-never', tool: 'delete_issue' }, { kind: 'refused-never', write: true });
    expect(recorded).toHaveLength(REFUSAL_BURST + 2);
    expect(recorded.at(-2)!.data.outcome).toBe('refused-invalid');
    expect(recorded.at(-1)!.data).toMatchObject({ outcome: 'refused-never', tool: 'delete_issue' });
    log.report();
    expect(recorded.at(-1)).toMatchObject({ event: 'refusals-not-recorded', data: { count: 1, first: 'mcp-call', tool: `t${REFUSAL_BURST}` } });
  });
});

describe('a refused GitHub write after a flood of cheap refusals', () => {
  let env: GithubEnv | undefined;
  afterEach(async () => {
    await env?.close();
    env = undefined;
  });

  it('is on the chain with its repo, method and path', async () => {
    env = await startGithubEnv();
    const m = await env.machine();
    const launch = await m.launch();
    const refused = () => env!.stack.host.store.audit().filter((e) => e.event === 'github-refused');
    // Each refused before GitHub, as a read: a credential the launch was not given. Until one is only counted
    // (the budget refills one a second meanwhile).
    let sent = 0;
    for (let before = -1; refused().length !== before && sent < REFUSAL_BURST + 200; sent++) {
      before = refused().length;
      expect((await m.request('GET', `/repos/owner/repo/issues/${sent}`, { token: 'ghp_madeUpPersonalToken000000000000000000' })).status).toBe(401);
    }
    expect(sent).toBeGreaterThan(REFUSAL_BURST);
    expect(refused().length).toBeLessThan(sent);
    expect((await m.request('POST', '/gists', { token: launch.token, body: { files: { 'a.txt': { content: 'x' } } } })).status).toBe(403);
    expect(refused().at(-1)!.data).toMatchObject({ repo: 'owner/repo', method: 'POST', path: 'api.github.com/gists', status: 403 });
    expect(env.fake.requests.filter((r) => r.path === '/gists')).toEqual([]);
  }, 120_000);

  it('budgets a flood of refused POSTs, cheap and write alike, and counts the rest with the targets they covered', async () => {
    env = await startGithubEnv();
    const m = await env.machine();
    const launch = await m.launch();
    const audit = () => env!.stack.host.store.audit();
    const refused = () => audit().filter((e) => e.event === 'github-refused');
    /** Send until one is only counted; returns how many were sent and how many recorded. */
    const flood = async (send: (i: number) => Promise<number>, status: number) => {
      const start = refused().length;
      let sent = 0;
      for (let before = -1; refused().length !== before && sent < REFUSAL_BURST + 200; sent++) {
        before = refused().length;
        expect(await send(sent)).toBe(status);
      }
      return { sent, recorded: refused().length - start };
    };
    // Cheap whatever the method: a GraphQL POST with a credential this launch was not given.
    const cheap = await flood((i) => m.request('POST', '/graphql', { token: 'ghp_madeUpPersonalToken000000000000000000', body: { query: `mutation { m${i} }` } }).then((r) => r.status), 401);
    // Writes with this launch's own credential, each to another place.
    const writes = await flood((i) => m.request('POST', `/repos/someone/else${i}/issues`, { token: launch.token, body: { title: 't' } }).then((r) => r.status), 403);
    for (const f of [cheap, writes]) {
      expect(f.sent).toBeGreaterThan(REFUSAL_BURST);
      // The burst, plus what refilled while they were sent (one a second).
      expect(f.recorded).toBeGreaterThanOrEqual(REFUSAL_BURST);
      expect(f.recorded).toBeLessThan(f.sent);
    }
    env.stack.host.router.refusals.report();
    const counts = audit().filter((e) => e.event === 'refusals-not-recorded' && e.data.first === 'github-refused');
    expect(counts.map((c) => c.data.count).sort()).toEqual([cheap.sent - cheap.recorded, writes.sent - writes.recorded].sort());
    const ofWrites = counts.find((c) => String(c.data.path).startsWith('api.github.com/repos/someone/'))!;
    expect(ofWrites.data.targets).toEqual(Array.from({ length: writes.sent - writes.recorded }, (_, k) => `POST api.github.com/repos/someone/else${writes.recorded + k}/issues`).slice(0, MAX_TARGETS));
    expect(ofWrites.data.notListed).toBe(Math.max(0, writes.sent - writes.recorded - MAX_TARGETS));
    // Only the setup's own App conversion reached GitHub.
    expect(env.fake.requests.filter((r) => r.method === 'POST' && !r.path.startsWith('/app-manifests/'))).toEqual([]);
  }, 120_000);
});
