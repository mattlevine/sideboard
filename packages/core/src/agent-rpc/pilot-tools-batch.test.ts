import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudePilotSdkServer } from '../agents/claude-sdk-tools.js';
import { DETACHED_JOBS_DIR } from '../paths/workspace-scratch.js';
import { handleJobWait } from './handlers.js';
import { createPilotRpcExecutors } from './pilot-tools.js';
import { AgentRpcServer } from './server.js';

const SHORT_HOLD_MS = 400;

describe('a batch of wait_for_job calls on one job', () => {
  let dir: string;
  let server: AgentRpcServer;
  let holds: number;
  let holdMs: number;
  let rpc: { url: string; authToken: string };

  const jobDir = (id: string) => join(dir, DETACHED_JOBS_DIR, id);
  const startJob = (id: string, pid = process.pid) => {
    mkdirSync(jobDir(id), { recursive: true });
    writeFileSync(join(jobDir(id), 'pid'), `${pid}\n`);
    writeFileSync(join(jobDir(id), 'log'), '');
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sideboard-batch-wait-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dir);
    holds = 0;
    holdMs = SHORT_HOLD_MS;
    server = new AgentRpcServer({
      cwd: () => '/',
      handlers: {
        'job.wait': (params, ctx) => {
          holds += 1;
          return handleJobWait(params, ctx, undefined, { holdMs });
        },
      },
    });
    const meta = await server.listen({ host: '127.0.0.1', port: 0 });
    rpc = { url: meta.transports[0]!.url, authToken: meta.authToken };
  });

  afterEach(async () => {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const waitFor = (exec: ReturnType<typeof createPilotRpcExecutors>, id: string) =>
    exec.wait_for_job({ id }).then((raw) => JSON.parse(raw));

  it('takes one hold for N waits, and the holding call keeps the log lines', async () => {
    startJob('pack');
    holdMs = 10_000;
    const exec = createPilotRpcExecutors({ cwd: dir, rpc });
    try {
      const batch = Array.from({ length: 5 }, () => waitFor(exec, 'pack'));
      const rest = await Promise.all(batch.slice(1));
      for (const r of rest) {
        expect(r).toMatchObject({ stillRunning: true, duplicate: true, id: 'pack', delta: '' });
        expect(r.hint).toMatch(/Wait once/);
      }
      appendFileSync(join(jobDir('pack'), 'log'), 'built\n');
      writeFileSync(join(jobDir('pack'), 'exit'), '0\n');
      writeFileSync(join(jobDir('pack'), 'pid'), '0\n');
      expect(await batch[0]).toMatchObject({ stillRunning: false, ok: true, delta: 'built' });
      expect(holds).toBe(1);
    } finally {
      exec.close();
    }
  });

  it('marks only the repeats as duplicates when the job fails during the hold', async () => {
    startJob('pack');
    holdMs = 10_000;
    const exec = createPilotRpcExecutors({ cwd: dir, rpc });
    try {
      const batch = [waitFor(exec, 'pack'), waitFor(exec, 'pack')];
      expect(await batch[1]).toMatchObject({ duplicate: true });
      // Dies with no exit file.
      writeFileSync(join(jobDir('pack'), 'pid'), '0\n');
      const held = await batch[0];
      expect(held).toMatchObject({ stillRunning: false, failed: true, status: 'failed' });
      expect(held.duplicate).toBeUndefined();
    } finally {
      exec.close();
    }
  });

  it('checks only the job asked about', async () => {
    startJob('pack');
    // Another job whose pid cannot be read (EISDIR).
    mkdirSync(join(jobDir('broken'), 'pid'), { recursive: true });
    const exec = createPilotRpcExecutors({ cwd: dir, rpc });
    try {
      const both = await Promise.all([waitFor(exec, 'pack'), waitFor(exec, 'pack')]);
      expect(both[1]).toMatchObject({ duplicate: true });
    } finally {
      exec.close();
    }
  });

  it('passes a repeat through when its own pid cannot be read', async () => {
    mkdirSync(join(jobDir('broken'), 'pid'), { recursive: true });
    const exec = createPilotRpcExecutors({ cwd: dir, rpc });
    try {
      const both = await Promise.all([waitFor(exec, 'broken'), waitFor(exec, 'broken')]);
      for (const r of both) expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/EISDIR/) });
    } finally {
      exec.close();
    }
  });

  it('holds again for a separate later wait', async () => {
    startJob('pack');
    const exec = createPilotRpcExecutors({ cwd: dir, rpc });
    try {
      await Promise.all([waitFor(exec, 'pack'), waitFor(exec, 'pack')]);
      const started = Date.now();
      const later = await waitFor(exec, 'pack');
      expect(Date.now() - started).toBeGreaterThanOrEqual(SHORT_HOLD_MS - 50);
      expect(later.progress).not.toMatch(/already waiting/);
      expect(holds).toBe(2);
    } finally {
      exec.close();
    }
  });

  it('holds for each of two different jobs', async () => {
    startJob('pack');
    startJob('test');
    const exec = createPilotRpcExecutors({ cwd: dir, rpc });
    try {
      await Promise.all([waitFor(exec, 'pack'), waitFor(exec, 'test')]);
      expect(holds).toBe(2);
    } finally {
      exec.close();
    }
  });

  it('never answers "already waiting" for a job that is not running', async () => {
    startJob('done', 0);
    writeFileSync(join(jobDir('done'), 'exit'), '0\n');
    const exec = createPilotRpcExecutors({ cwd: dir, rpc });
    try {
      const both = await Promise.all([waitFor(exec, 'done'), waitFor(exec, 'done')]);
      for (const r of both) expect(r).toMatchObject({ stillRunning: false, ok: true });
    } finally {
      exec.close();
    }
  });

  it('marks the Claude SDK wait_for_job read-only, so Claude runs a batch at once', () => {
    const extras = new Map<string, unknown>();
    const { exec } = createClaudePilotSdkServer(
      () => ({}),
      (name, _description, _schema, _handler, extra) => extras.set(name, extra),
      { cwd: dir, rpc },
    );
    expect(extras.get('wait_for_job')).toEqual({ annotations: { readOnlyHint: true } });
    expect(extras.get('stop_job')).toBeUndefined();
    exec.close();
  });
});
