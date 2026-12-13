import type { Thread } from '../types/thread.js';
import {
  leadAgentInfo,
  readLeadBriefingRecord,
  resolveLeadAgent,
  writeLeadBriefingRecord,
  type LeadAgentInfo,
} from './lead-agent.js';
import { normalizeWeeklyTime } from './schedule-when.js';
import {
  createSchedule,
  deleteSchedule,
  getSchedule,
  updateSchedule,
  type ScheduledTask,
} from './schedules.js';

/**
 * The lead's daily briefing (Next 5, slice 3): one automation in the
 * schedules store, bound to the lead's chat, that sends the Brief me prompt
 * every morning and tidies the lead's memory in the same turn.
 *
 * The lead record (`lead-agent.json`) names the automation by id, so it is
 * found again without matching its prompt or name, and there is never more
 * than one. The person turns it on, off, or moves its time on the lead's home
 * strip; it also shows in Automations like any other. When the lead moves to
 * another chat (a quota continuation, or a new lead after an archive),
 * {@link syncLeadBriefing} moves the automation with it.
 */

/** Brief me on the lead's home strip, and the daily briefing. The only copy. */
export const LEAD_BRIEF_PROMPT =
  'Brief me: what shipped, what is running, and what needs me. Act on what you can first; list only what is left for me.';

/** Added to the scheduled briefing, so tidying needs no nightly job of its own. */
export const LEAD_BRIEFING_TIDY_LINE =
  'Then tidy your memory (lead_memory tidy) if it is near the cap or holds stale or repeated lines.';

/** The automation's name in Automations. Not used to find it. */
export const LEAD_BRIEFING_NAME = 'Lead daily briefing';
export const DEFAULT_LEAD_BRIEFING_TIME = '08:00';
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

export function leadBriefingPrompt(): string {
  return `${LEAD_BRIEF_PROMPT}\n${LEAD_BRIEFING_TIDY_LINE}`;
}

/** The briefing as the home strip shows it. */
export interface LeadBriefingInfo {
  /** True when the automation exists and is enabled. */
  enabled: boolean;
  /** `HH:mm`, local time. */
  time: string;
  /** The Brief me prompt (the button sends it as is). */
  prompt: string;
}

/** `getLeadAgent` for the desktop home strip: the lead plus its briefing. */
export type LeadHomeInfo = LeadAgentInfo & { briefing: LeadBriefingInfo };

function timeOf(task: ScheduledTask | null, fallback: string): string {
  return task?.when.kind === 'weekly' ? task.when.time : fallback;
}

/**
 * Line the briefing automation up with the lead. Returns it, or null when
 * there is none.
 *
 * - Bound to another chat (the lead moved): rebind it to the live lead.
 * - Gone while the lead is the chat it was bound to: the person deleted it in
 *   Automations, so the briefing is off.
 * - Gone after the lead moved: archiving the old chat dropped it (the store
 *   removes a chat's automations on archive), so make it again on the live lead.
 * - No live lead: leave it as it is.
 */
export function syncLeadBriefing(lead: Thread | null = resolveLeadAgent()): ScheduledTask | null {
  const record = readLeadBriefingRecord();
  if (!record) return null;
  const task = getSchedule(record.scheduleId);
  if (!lead) return task;
  if (task) {
    if (task.threadId === lead.id) return task;
    const moved = updateSchedule(task.id, { threadId: lead.id });
    writeLeadBriefingRecord({ ...record, threadId: lead.id });
    return moved;
  }
  if (record.threadId === lead.id) {
    writeLeadBriefingRecord(null);
    return null;
  }
  return createBriefing(lead.id, record.time ?? DEFAULT_LEAD_BRIEFING_TIME);
}

function createBriefing(threadId: string, time: string): ScheduledTask {
  const task = createSchedule({
    name: LEAD_BRIEFING_NAME,
    prompt: leadBriefingPrompt(),
    when: { kind: 'weekly', days: EVERY_DAY, time },
    threadId,
    createdBy: 'ui',
  });
  writeLeadBriefingRecord({ scheduleId: task.id, threadId, time });
  return task;
}

function infoFor(task: ScheduledTask | null): LeadBriefingInfo {
  const record = readLeadBriefingRecord();
  return {
    enabled: Boolean(task?.enabled),
    time: timeOf(task, record?.time ?? DEFAULT_LEAD_BRIEFING_TIME),
    prompt: LEAD_BRIEF_PROMPT,
  };
}

export function getLeadBriefing(lead: Thread | null = resolveLeadAgent()): LeadBriefingInfo {
  return infoFor(syncLeadBriefing(lead));
}

export function leadHomeInfo(): LeadHomeInfo {
  const info = leadAgentInfo();
  return { ...info, briefing: getLeadBriefing() };
}

/**
 * The home strip's toggle and time. On: one daily automation on the lead's
 * chat at `time` (made, or moved and re-enabled). Off: the automation is
 * deleted. Throws when turning on with no lead.
 */
export function setLeadBriefing(input: { enabled: boolean; time?: string }): LeadBriefingInfo {
  const lead = resolveLeadAgent();
  const current = syncLeadBriefing(lead);
  if (!input.enabled) {
    if (current) deleteSchedule(current.id);
    writeLeadBriefingRecord(null);
    return infoFor(null);
  }
  if (!lead) throw new Error('There is no lead yet. Send it a message first.');
  const time = normalizeWeeklyTime(
    input.time ?? timeOf(current, readLeadBriefingRecord()?.time ?? DEFAULT_LEAD_BRIEFING_TIME),
  );
  if (!current) return infoFor(createBriefing(lead.id, time));
  const sameTime = current.when.kind === 'weekly' && current.when.time === time && current.when.days.length === 7;
  const task = updateSchedule(current.id, {
    enabled: true,
    threadId: lead.id,
    prompt: leadBriefingPrompt(),
    ...(sameTime ? {} : { when: { kind: 'weekly', days: EVERY_DAY, time } }),
  });
  writeLeadBriefingRecord({ scheduleId: task.id, threadId: lead.id, time });
  return infoFor(task);
}
