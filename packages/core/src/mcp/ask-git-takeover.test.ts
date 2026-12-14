import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Thread } from '../types/thread.js';

/**
 * An orchestrator merges through ask_git, not only send_to_chat, so ask_git
 * must take over a checkout whose orchestrator is archived: then the person's
 * merge grant in the new orchestrator reaches it (store/merge-gate.ts).
 * Runs the real MCP server against a store on disk.
 */
describe('ask_git takes over an archived orchestrator’s checkout', () => {
  let data: string;
  const threadsDir = () => join(data, 'threads');
  const write = (t: Partial<Thread> & { id: string }) =>
    writeFileSync(
      join(threadsDir(), `${t.id}.json`),
      JSON.stringify({
        title: t.id,
        status: 'idle',
        sourceType: 'pr',
        sourceRef: t.id,
        repoPath: join(data, 'repo'),
        worktreePath: join(data, 'wt', t.id),
        branchName: t.id,
        parentThreadId: null,
        createdAt: '2026-12-13T00:00:00.000Z',
        updatedAt: '2026-12-13T00:00:00.000Z',
        agent: 'claude',
        messages: [],
        queue: [],
        prUrl: null,
        ...t,
      }),
    );
  const orchestrator = (id: string, over: Partial<Thread> = {}) =>
    write({ id, sourceType: 'orchestration', repoPath: '__global__', worktreePath: join(data, 'global'), ...over });
  const parentOf = (id: string) =>
    (JSON.parse(readFileSync(join(threadsDir(), `${id}.json`), 'utf8')) as Thread).parentThreadId;

  beforeEach(() => {
    data = mkdtempSync(join(tmpdir(), 'sideboard-ask-git-takeover-'));
    mkdirSync(threadsDir(), { recursive: true });
    vi.stubEnv('SIDEBOARD_APP_DATA', data);
    vi.stubEnv('SIDEBOARD_MCP_PROFILE', 'orchestration');
    vi.stubEnv('SIDEBOARD_ORCHESTRATOR_THREAD_ID', 'lead');
    vi.stubEnv('SIDEBOARD_THREAD_ID', 'lead');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(data, { recursive: true, force: true });
  });

  it('moves an archived run’s worker to the caller, and leaves a live peer’s worker alone', async () => {
    orchestrator('lead');
    orchestrator('old', { status: 'archived' });
    orchestrator('peer');
    write({ id: 'w570', parentThreadId: 'old' });
    write({ id: 'w9', parentThreadId: 'peer' });

    vi.resetModules();
    const { createSideboardMcpServer } = await import('./server.js');
    const server = await createSideboardMcpServer();
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);

    // No PR is linked, so the merge prompt itself is refused: the takeover is what this checks.
    const merge = await client.callTool({ name: 'ask_git', arguments: { ref: 'w570', action: 'merge' } });
    expect(merge.isError).toBe(true);
    expect(parentOf('w570')).toBe('lead');

    await client.callTool({ name: 'ask_git', arguments: { ref: 'w9', action: 'merge' } });
    expect(parentOf('w9')).toBe('peer');
    await client.close();
  }, 60_000);
});
