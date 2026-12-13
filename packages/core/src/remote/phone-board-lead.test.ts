import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGlobalChat } from '../store/global-workspace.js';
import { ensureLeadAgent, saveLeadRole } from '../store/lead-agent.js';
import { isPhoneBoardDataFile, phoneBoardKey, startPhoneBoardSync } from './phone-board-sync.js';
import { listPhoneSidebar, type PhoneChatSummary, type PhoneSidebar } from './phone-chats.js';

describe('phone board sync: the Lead row', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-board-lead-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const row: PhoneChatSummary = { id: 'l', title: 'Lead', status: 'idle', preview: '', updatedAt: 't0', agent: 'claude' };
  const key = (patch: Partial<PhoneChatSummary>) => phoneBoardKey({ orchestration: [{ ...row, ...patch }], projects: [] });

  it('changes the key when only the Lead mark or its role changes', () => {
    expect(key({ lead: true })).not.toBe(key({}));
    expect(key({ lead: true, role: 'Ship the phone.' })).not.toBe(key({ lead: true }));
    expect(key({ lead: true, role: 'Ship the phone.' })).not.toBe(key({ lead: true, role: 'Keep the Mac calm.' }));
  });

  it('watches the file a role save writes', () => {
    saveLeadRole('Triage first.');
    const record = join(dataDir, 'lead-agent.json');
    expect(existsSync(record)).toBe(true);
    expect(isPhoneBoardDataFile(record)).toBe(true);
    expect(isPhoneBoardDataFile(join(dataDir, 'lead-memory.json'))).toBe(false);
  });

  it('pushes the sidebar again when only the role changes', () => {
    vi.useFakeTimers();
    ensureLeadAgent(createGlobalChat);
    saveLeadRole('Ship the phone.');
    let notify = () => {};
    const sent: PhoneSidebar[] = [];
    const stop = startPhoneBoardSync({
      debounceMs: 50,
      list: () => listPhoneSidebar('viewer'),
      subscribe: (fn) => {
        notify = fn;
        return () => undefined;
      },
      events: () => () => {},
      onSidebar: (next) => sent.push(next),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.leadSupported).toBe(true);
    expect(sent[0]?.orchestration[0]).toMatchObject({ lead: true, role: 'Ship the phone.' });

    saveLeadRole('Keep the Mac calm.');
    notify();
    vi.advanceTimersByTime(50);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.orchestration[0]?.role).toBe('Keep the Mac calm.');
    stop();
  });
});
