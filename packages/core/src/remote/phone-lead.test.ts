import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import { createGlobalChat, GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { ensureLeadAgent, saveLeadRole } from '../store/lead-agent.js';
import { listPhoneSidebar, openPhoneChat } from './phone-chats.js';
import { phoneLeadRole } from './phone-lead.js';

describe('phone Lead row', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-lead-'));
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

  it('marks no row when there is no Lead yet, so the phone shows its empty state', () => {
    orch('Release');
    const list = rows();
    expect(list.map((row) => row.title)).toEqual(['Release']);
    expect(list.some((row) => row.lead)).toBe(false);
  });

  it('lists the Lead first with its role, then the other orchestrations in their order', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    saveLeadRole('Ship the phone.\nKeep the Mac calm.');
    const older = orch('Release');
    const newer = orch('Docs');
    updateThread(older.id, { title: 'Release' });
    updateThread(newer.id, { title: 'Docs' });
    const list = rows();
    expect(list[0]).toMatchObject({ id: lead.id, lead: true, role: 'Ship the phone. Keep the Mac calm.' });
    expect(list.slice(1).map((row) => row.lead)).toEqual([undefined, undefined]);
    expect(list.slice(1).map((row) => row.id).sort()).toEqual([older.id, newer.id].sort());
  });

  it('brings the Lead’s sub-orchestrators along under it', () => {
    const other = orch('Release');
    const lead = ensureLeadAgent(createGlobalChat);
    const sub = orch('Notes', { parentThreadId: lead.id, subOrchestrator: true });
    updateThread(other.id, { title: 'Release' });
    const list = rows();
    expect(list.map((row) => row.id)).toEqual([lead.id, sub.id, other.id]);
    expect(list[1]).toMatchObject({ reportsTo: lead.id });
  });

  it('sends no role when none is set', () => {
    ensureLeadAgent(createGlobalChat);
    const [first] = rows();
    expect(first?.lead).toBe(true);
    expect(first && 'role' in first).toBe(false);
  });

  it('opens an orchestration chat as its list row: Lead mark, role, and nesting', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    saveLeadRole('Triage first.');
    const other = orch('Release');
    const sub = orch('Notes', { parentThreadId: other.id, subOrchestrator: true });
    expect(openPhoneChat(lead.id)?.chat).toMatchObject({ lead: true, role: 'Triage first.' });
    expect(openPhoneChat(other.id)?.chat.lead).toBeUndefined();
    expect(openPhoneChat(sub.id)?.chat).toMatchObject({ reportsTo: other.id, depth: 1 });
    saveLeadRole('');
    expect(openPhoneChat(lead.id)?.chat.role).toBeUndefined();
  });

  it('keeps the role to one short line', () => {
    expect(phoneLeadRole('  a\n\n b  ')).toBe('a b');
    const long = phoneLeadRole('x'.repeat(400));
    expect(long.length).toBe(160);
    expect(long.endsWith('…')).toBe(true);
  });
});
