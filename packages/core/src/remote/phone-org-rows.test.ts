import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { listPhoneSidebar, openPhoneChat } from './phone-chats.js';

describe('phone org tree rows', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-org-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const orch = (title: string, extra: Partial<Parameters<typeof createEmptyThread>[0]> = {}) => {
    const thread = createEmptyThread({
      title,
      sourceType: 'orchestration',
      sourceRef: title,
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
      ...extra,
    });
    writeThread(thread);
    return thread;
  };
  const rows = () => listPhoneSidebar().orchestration;

  it('lists an errored sub-orchestrator in Needs you as failed, whether or not its parent is live', () => {
    const top = orch('Release');
    const sub = orch('Notes', { parentThreadId: top.id, subOrchestrator: true });
    updateThread(sub.id, { status: 'error', lastError: 'codex exited 1' });
    expect(rows().find((r) => r.id === sub.id)).toMatchObject({ attention: 'failed', needsYou: true, blockedReason: 'codex exited 1' });
    updateThread(top.id, { status: 'archived' });
    expect(rows().find((r) => r.id === sub.id)).toMatchObject({ attention: 'failed', needsYou: true, blockedReason: 'codex exited 1' });
  });

  it('lists a sub-orchestrator right under its parent; a fork stays top level', () => {
    const top = orch('Release');
    const other = orch('Docs');
    const sub = orch('Notes', { parentThreadId: top.id, subOrchestrator: true });
    const fork = orch('Release (fork)', { parentThreadId: top.id });
    const list = rows();
    const at = (id: string) => list.findIndex((r) => r.id === id);
    expect(at(sub.id)).toBe(at(top.id) + 1);
    expect(list[at(sub.id)]).toMatchObject({ reportsTo: top.id, depth: 1 });
    expect(list[at(fork.id)]?.reportsTo).toBeUndefined();
    expect(list[at(other.id)]?.reportsTo).toBeUndefined();
    expect(list[at(top.id)]).toMatchObject({ org: { workspaces: 0, orchestrators: 1, urgency: 'idle' } });
    expect(list[at(other.id)]?.org).toBeUndefined();
  });

  it('lists a quota chain once and opens an earlier link as the newest chat', () => {
    const first = orch('Release');
    const next = orch('Release', { parentThreadId: first.id });
    updateThread(next.id, { quotaContinuedFromId: first.id });
    updateThread(first.id, { quotaContinuationIds: [next.id] });
    const list = rows();
    expect(list.some((r) => r.id === first.id)).toBe(false);
    expect(list.find((r) => r.id === next.id)).toMatchObject({ earlierIds: [first.id] });
    expect(openPhoneChat(first.id)?.chat.id).toBe(next.id);
  });
});
