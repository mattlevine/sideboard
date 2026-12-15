import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { archiveCloudWorkspace, createCloudWorkspace, keepArchiveCopy, workspaceOp } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';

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
    for (let i = 0; i < 1000; i++) p.hostFor(id)!.store.appendTranscript('c', { at: i, role: 'agent', text: `${i} ${line}` });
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
});
