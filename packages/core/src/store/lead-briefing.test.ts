import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGlobalChat } from './global-workspace.js';
import { ensureLeadAgent, readLeadBriefingRecord } from './lead-agent.js';
import {
  DEFAULT_LEAD_BRIEFING_TIME,
  getLeadBriefing,
  LEAD_BRIEF_PROMPT,
  LEAD_BRIEFING_NAME,
  leadBriefingPrompt,
  leadHomeInfo,
  setLeadBriefing,
} from './lead-briefing.js';
import { createSchedule, deleteSchedule, listSchedules, updateSchedule } from './schedules.js';
import { updateThread } from './thread-store.js';

describe('lead-briefing', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-lead-brief-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is off at 08:00 by default, and the button prompt is the briefing prompt', () => {
    ensureLeadAgent(createGlobalChat);
    expect(getLeadBriefing()).toEqual({
      enabled: false,
      time: DEFAULT_LEAD_BRIEFING_TIME,
      prompt: LEAD_BRIEF_PROMPT,
    });
    expect(leadBriefingPrompt().startsWith(LEAD_BRIEF_PROMPT)).toBe(true);
    expect(leadBriefingPrompt()).toContain('lead_memory tidy');
    expect(listSchedules()).toHaveLength(0);
  });

  it('refuses to turn on with no lead', () => {
    expect(() => setLeadBriefing({ enabled: true })).toThrow(/no lead/);
    expect(listSchedules()).toHaveLength(0);
  });

  it('turning on makes one daily automation on the lead chat; again keeps one', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    expect(setLeadBriefing({ enabled: true })).toMatchObject({ enabled: true, time: '08:00' });
    setLeadBriefing({ enabled: true });
    const rows = listSchedules();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: LEAD_BRIEFING_NAME,
      prompt: leadBriefingPrompt(),
      threadId: lead.id,
      enabled: true,
      when: { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '08:00' },
    });
    expect(readLeadBriefingRecord()).toMatchObject({ scheduleId: rows[0].id, threadId: lead.id });
    expect(leadHomeInfo().briefing.enabled).toBe(true);
  });

  it('moving the time updates the same automation', () => {
    ensureLeadAgent(createGlobalChat);
    const first = setLeadBriefing({ enabled: true });
    expect(first.time).toBe('08:00');
    const id = listSchedules()[0].id;
    expect(setLeadBriefing({ enabled: true, time: '06:45' }).time).toBe('06:45');
    const rows = listSchedules();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(id);
    expect(rows[0].when).toMatchObject({ kind: 'weekly', time: '06:45' });
  });

  it('finds it by id after the person renames it or edits the prompt', () => {
    ensureLeadAgent(createGlobalChat);
    setLeadBriefing({ enabled: true });
    const id = listSchedules()[0].id;
    updateSchedule(id, { name: 'Morning', prompt: 'Something else' });
    setLeadBriefing({ enabled: true, time: '09:00' });
    expect(listSchedules()).toHaveLength(1);
    expect(listSchedules()[0].id).toBe(id);
    setLeadBriefing({ enabled: false });
    expect(listSchedules()).toHaveLength(0);
  });

  it('turning off deletes it and leaves other automations', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    setLeadBriefing({ enabled: true });
    createSchedule({ prompt: 'Other', when: { kind: 'every', every: '1h' }, threadId: lead.id, createdBy: 'ui' });
    expect(setLeadBriefing({ enabled: false }).enabled).toBe(false);
    expect(listSchedules().map((r) => r.prompt)).toEqual(['Other']);
    expect(readLeadBriefingRecord()).toBeNull();
  });

  it('reads off when the person deletes it in Automations, and does not bring it back', () => {
    ensureLeadAgent(createGlobalChat);
    setLeadBriefing({ enabled: true });
    deleteSchedule(listSchedules()[0].id);
    expect(getLeadBriefing().enabled).toBe(false);
    expect(listSchedules()).toHaveLength(0);
    expect(readLeadBriefingRecord()).toBeNull();
  });

  it('reads off while disabled in Automations; turning on re-enables the same one', () => {
    ensureLeadAgent(createGlobalChat);
    setLeadBriefing({ enabled: true });
    const id = listSchedules()[0].id;
    updateSchedule(id, { enabled: false });
    expect(getLeadBriefing().enabled).toBe(false);
    setLeadBriefing({ enabled: true });
    expect(listSchedules()).toEqual([expect.objectContaining({ id, enabled: true })]);
  });

  it('follows the lead to a quota continuation', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    setLeadBriefing({ enabled: true, time: '07:30' });
    const next = createGlobalChat({ agent: 'claude', title: 'Lead (continued)' });
    updateThread(next.id, { quotaContinuedFromId: lead.id });
    updateThread(lead.id, { quotaContinuationIds: [next.id] });
    expect(getLeadBriefing().enabled).toBe(true);
    const rows = listSchedules();
    expect(rows).toHaveLength(1);
    expect(rows[0].threadId).toBe(next.id);
    // Archiving the old chat no longer drops it.
    updateThread(lead.id, { status: 'archived' });
    expect(listSchedules()).toHaveLength(1);
  });

  it('is made again on a new lead after the old lead chat is archived', () => {
    const lead = ensureLeadAgent(createGlobalChat);
    setLeadBriefing({ enabled: true, time: '07:15' });
    updateThread(lead.id, { status: 'archived' });
    // The store drops a chat's automations on archive.
    expect(listSchedules()).toHaveLength(0);
    const fresh = ensureLeadAgent(createGlobalChat);
    expect(fresh.id).not.toBe(lead.id);
    expect(getLeadBriefing()).toMatchObject({ enabled: true, time: '07:15' });
    const rows = listSchedules();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ threadId: fresh.id, name: LEAD_BRIEFING_NAME });
  });
});
