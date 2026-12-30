import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPilotRpcExecutors } from './pilot-tools.js';
import type { AgentRpcHandler } from './handlers.js';
import { AgentRpcServer } from './server.js';

describe('createPilotRpcExecutors guards', () => {
  let dataDir: string;
  let server: AgentRpcServer;
  let release: Array<() => void>;

  async function start(handlers: Record<string, AgentRpcHandler>) {
    server = new AgentRpcServer({ cwd: () => '/', handlers });
    const meta = await server.listen({ host: '127.0.0.1', port: 0 });
    return { url: meta.transports[0]!.url, authToken: meta.authToken };
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-pilot-guard-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    release = [];
  });

  afterEach(async () => {
    for (const fn of release) fn();
    await server?.close();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('wait_for_job returns stillRunning when the reply misses the guard, and keeps its log lines', async () => {
    let calls = 0;
    const rpc = await start({
      'job.wait': async (params) => {
        calls += 1;
        const id = (params as { id: string }).id;
        if (calls === 1) {
          // Answers after the hook stopped listening.
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { stillRunning: true, status: 'running', id, delta: 'late line', progress: '' };
        }
        return { stillRunning: false, ok: true, status: 'ok', id, delta: 'last line', progress: '' };
      },
    });
    const exec = createPilotRpcExecutors({ cwd: '/work', rpc, holdGuardMs: 50 });
    try {
      const started = Date.now();
      const first = JSON.parse(await exec.wait_for_job({ id: 'pack' }));
      expect(Date.now() - started).toBeLessThan(140);
      expect(first).toMatchObject({ stillRunning: true, status: 'running', id: 'pack' });
      expect(first.hint).toMatch(/wait_for_job again/);
      await new Promise((resolve) => setTimeout(resolve, 200));
      const second = JSON.parse(await exec.wait_for_job({ id: 'pack' }));
      expect(second.ok).toBe(true);
      expect(second.delta).toBe('late line\nlast line');
    } finally {
      exec.close();
    }
  });

  it('wait_for_job asks for one slice while a late reply is owed, so its lines stay in order', async () => {
    const asked: unknown[] = [];
    const rpc = await start({
      'job.wait': async (params) => {
        const { id, catchUp } = params as { id: string; catchUp?: boolean };
        asked.push(catchUp);
        const call = asked.length;
        if (call === 1) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { stillRunning: true, status: 'running', id, earlier: 'a', delta: 'b' };
        }
        return { stillRunning: true, status: 'running', id, delta: call === 2 ? 'c' : 'd' };
      },
    });
    const exec = createPilotRpcExecutors({ cwd: '/work', rpc, holdGuardMs: 50 });
    try {
      await exec.wait_for_job({ id: 'pack' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const second = JSON.parse(await exec.wait_for_job({ id: 'pack' }));
      expect(second).toMatchObject({ earlier: 'a', delta: 'b\nc' });
      expect(Object.keys(second).indexOf('earlier')).toBe(Object.keys(second).indexOf('delta') - 1);
      await exec.wait_for_job({ id: 'pack' });
      expect(asked).toEqual([undefined, true, undefined]);
    } finally {
      exec.close();
    }
  });

  it('wait_for_turn returns stillRunning when the reply misses the guard', async () => {
    const rpc = await start({
      'turn.wait': () => new Promise((resolve) => release.push(() => resolve({}))),
    });
    const exec = createPilotRpcExecutors({ cwd: '/work', rpc, holdGuardMs: 50 });
    try {
      const result = JSON.parse(await exec.wait_for_turn({ ref: 'child-1' }));
      expect(result).toMatchObject({ stillRunning: true, id: 'child-1', taskState: 'working' });
    } finally {
      exec.close();
    }
  });

  it('other methods return an error when the reply misses the guard', async () => {
    const rpc = await start({
      'job.stop': () => new Promise((resolve) => release.push(() => resolve({}))),
    });
    const exec = createPilotRpcExecutors({ cwd: '/work', rpc, callGuardMs: 50 });
    try {
      const result = JSON.parse(await exec.stop_job({ id: 'pack' }));
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/did not answer job\.stop/);
    } finally {
      exec.close();
    }
  });
});
