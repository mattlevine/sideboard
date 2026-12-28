import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOrchestrator } from '../../orchestrator/orchestrator.js';
import { turnFinishedEvent } from '../../orchestrator/stop-reason.js';
import { createEmptyThread, readThread, writeThread } from '../../store/thread-store.js';
import { CloudClientError, type CloudClient } from '../client/cloud-client.js';
import { leadLink, leadTurns } from './mac-lead-wiring.js';

describe('F11: a turn this Mac cuts off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-turns-'));
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is not recorded as stopped by the user, and stays as quiet', () => {
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app'));
    const chat = createEmptyThread({ title: 'cut', sourceType: 'branch', sourceRef: 'main', branchName: 'thread/cut', worktreePath: join(dir, 'checkout'), repoPath: join(dir, 'repo'), agent: 'claude' });
    writeThread({ ...chat, status: 'running' });
    const turns = leadTurns(getOrchestrator());
    turns.stop(chat.id, 'your cloud took over while this Mac was out of reach');
    turns.dispose();

    const after = readThread(chat.id)!;
    const why = 'Cut off on this Mac: your cloud took over while this Mac was out of reach';
    expect(after).toMatchObject({ status: 'stopped', lastError: why, stop: { kind: 'stop', reason: why } });
    expect(turnFinishedEvent(chat.id, 1, true, after.lastError)).toMatchObject({ routineStop: true });
  });
});

describe('F11: what the Mac says to the cloud', () => {
  it('gives up a connection that stops answering, so it is made again', async () => {
    const close = vi.fn();
    let why = 'lead-beat timed out';
    const client = { role: 'owner', close, request: async () => Promise.reject(new CloudClientError(why)) } as unknown as CloudClient;
    await expect(leadLink(() => client).request({ type: 'lead-beat' } as never)).rejects.toThrow('timed out');
    expect(close).toHaveBeenCalledOnce();

    why = 'cloud host busy';
    await expect(leadLink(() => client).request({ type: 'lead-beat' } as never)).rejects.toThrow('busy');
    expect(close).toHaveBeenCalledOnce();
  });
});
