import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  createSchedule,
  deleteSchedule,
  getSchedule,
  listSchedules,
  parseWeeklyDays,
  resolveScheduleThreadId,
  scheduleNeedsCaffeinate,
  updateSchedule,
  type ScheduledTask,
  type ScheduleWhen,
} from '../store/schedules.js';
import { fireSchedule } from '../orchestrator/schedule-runner.js';
import { mcpJson } from './issue-list.js';

function text(payload: unknown, isError = false) {
  return mcpJson(payload, isError);
}

function fail(err: unknown) {
  return text(
    { error: err instanceof Error ? err.message : String(err) },
    true,
  );
}

type CadenceArgs = {
  at?: string;
  every?: string;
  cron?: string;
  tz?: string;
  time?: string;
  days?: string;
};

function parseWhen(args: CadenceArgs): ScheduleWhen {
  const at = args.at?.trim();
  const every = args.every?.trim();
  const cron = args.cron?.trim();
  const time = args.time?.trim();
  const days = args.days?.trim();
  if (days && !time && !at && !every && !cron) {
    throw new Error('days needs time (HH:mm), for example time=07:30 days=weekdays');
  }
  const picked = [at, every, cron, time].filter(Boolean);
  if (picked.length !== 1) {
    throw new Error(
      'Pass exactly one of at (ISO datetime), every (15m/1h/6h/1d), time (HH:mm), or cron',
    );
  }
  if (at) return { kind: 'once', at };
  if (every) return { kind: 'every', every };
  if (time) {
    return {
      kind: 'weekly',
      time,
      days: parseWeeklyDays(days || 'daily'),
      tz: args.tz?.trim() || undefined,
    };
  }
  return {
    kind: 'cron',
    expr: cron!,
    tz: args.tz?.trim() || undefined,
  };
}

/**
 * Partial `time` / `days` edits apply only to an existing weekly job.
 * Both together switch any cadence to weekly. One of them on an interval,
 * cron, or one-shot job would drop that cadence.
 */
export function whenFromUpdate(id: string, args: CadenceArgs): ScheduleWhen | undefined {
  const at = args.at?.trim();
  const every = args.every?.trim();
  const cron = args.cron?.trim();
  const time = args.time?.trim();
  const days = args.days?.trim();
  const tzSet = args.tz !== undefined;
  if (!at && !every && !cron && !time && !days && !tzSet) return undefined;
  if ((time || days) && !at && !every && !cron) {
    const current = getSchedule(id);
    const weekly = current?.when.kind === 'weekly' ? current.when : null;
    if (!weekly && !(time && days)) {
      const kind = current?.when.kind ?? 'missing';
      throw new Error(
        `time and days change a days-at-a-time automation. This job is ${kind}. Pass time and days together to switch it, or at / every / cron to replace the cadence.`,
      );
    }
    const clock = time || weekly?.time;
    if (!clock) {
      throw new Error('time (HH:mm) is required, for example time=07:30 days=weekdays');
    }
    const prevTz =
      current?.when.kind === 'weekly' || current?.when.kind === 'cron' ? current.when.tz : undefined;
    return {
      kind: 'weekly',
      time: clock,
      days: days ? parseWeeklyDays(days) : (weekly?.days ?? parseWeeklyDays('daily')),
      tz: tzSet ? args.tz?.trim() || undefined : prevTz,
    };
  }
  if (!at && !every && !cron && !time && !days && tzSet) {
    const current = getSchedule(id);
    if (current?.when.kind === 'weekly' || current?.when.kind === 'cron') {
      return { ...current.when, tz: args.tz?.trim() || undefined };
    }
    return undefined;
  }
  return parseWhen(args);
}

function createdHint(schedule: ScheduledTask): string {
  const awake = scheduleNeedsCaffeinate(schedule)
    ? ' Caffeinate while automations are enabled is now on so the Mac can stay awake until this job is due.'
    : '';
  const fresh = schedule.threadId
    ? ' This job is removed when that chat is archived.'
    : schedule.archiveChat === false
      ? ' This job leaves the new chat open so you can keep talking.'
      : ' A new Global chat is archived when the run finishes (History keeps the last 5 archived chats; the schedule keeps the last 10 runs). Pass archiveChat=false to leave it open.';
  return `Fires while Sideboard.app is running.${fresh}${awake}`;
}

/**
 * Local schedule tools (worktree + orchestration). Jobs persist in
 * schedules.json and fire from the desktop host via send / startOrchestration.
 */
export function registerScheduleTools(server: McpServer): void {
  server.tool(
    'list_schedules',
    'List local automations. Each row has runs: recent fires ({at, threadId, error}), newest first. Jobs fire only while Sideboard.app is running; sleep delays a run, which is not a failure.',
    {},
    async () => {
      try {
        return text({ schedules: listSchedules() });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'create_schedule',
    'Create a local automation. When due, it sends prompt to chatId, or starts a new Global orchestration chat that is archived when the run finishes unless archiveChat=false. Pass exactly one of at, every, time, or cron. Creating or enabling a future job turns on Settings → Advanced → Caffeinate while automations are enabled. Fires only while Sideboard.app is running.',
    {
      prompt: z.string(),
      name: z.string().optional(),
      at: z.string().optional().describe('ISO datetime, one-shot'),
      every: z.string().optional().describe('Interval: 15m, 1h, 6h, 1d'),
      time: z
        .string()
        .optional()
        .describe('HH:mm, 24-hour. Omit days for daily.'),
      days: z
        .string()
        .optional()
        .describe('daily, weekdays, weekends, mon,wed,fri, or mon-fri. Needs time.'),
      cron: z.string().optional().describe('5-field cron'),
      tz: z
        .string()
        .optional()
        .describe('IANA timezone. Default system.'),
      archiveChat: z.boolean().optional(),
      chatId: z
        .string()
        .optional()
        .describe(
          'Chat id or "self". The job is removed when that chat is archived.',
        ),
      threadId: z
        .string()
        .optional()
        .describe('Alias for chatId.'),
      agent: z
        .enum(['claude', 'cursor', 'codex', 'opencode'])
        .optional()
        .describe('Default: Account default'),
      model: z.string().optional(),
    },
    async (args) => {
      try {
        const when = parseWhen(args);
        const rawChatId = args.chatId ?? args.threadId;
        const threadId = resolveScheduleThreadId(rawChatId);
        if (rawChatId?.trim().toLowerCase() === 'self' && !threadId) {
          return fail(
            new Error(
              'chatId=self needs this chat id (SIDEBOARD_THREAD_ID or SIDEBOARD_ORCHESTRATOR_THREAD_ID)',
            ),
          );
        }
        const schedule = createSchedule({
          name: args.name,
          prompt: args.prompt,
          when,
          threadId,
          agent: args.agent,
          model: args.model,
          archiveChat: args.archiveChat,
          createdBy: 'mcp',
        });
        return text({
          schedule,
          hint: createdHint(schedule),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'update_schedule',
    'Update an automation; omitted fields stay. at, every, or cron (one) replaces the cadence. time or days alone edit a weekly job; both switch any job to weekly.',
    {
      id: z.string(),
      prompt: z.string().optional(),
      name: z.string().optional(),
      at: z.string().optional(),
      every: z.string().optional(),
      time: z.string().optional().describe('HH:mm, 24-hour'),
      days: z
        .string()
        .optional()
        .describe('daily, weekdays, weekends, or mon,wed,fri'),
      cron: z.string().optional(),
      tz: z.string().optional(),
      archiveChat: z.boolean().optional(),
      chatId: z
        .string()
        .optional()
        .describe(
          'Chat id, "self", or "" for a new Global chat each run.',
        ),
      threadId: z
        .string()
        .optional()
        .describe('Alias for chatId.'),
      agent: z.enum(['claude', 'cursor', 'codex', 'opencode']).optional(),
      model: z.string().optional(),
      enabled: z.boolean().optional(),
    },
    async (args) => {
      try {
        const when = whenFromUpdate(args.id, args);
        let threadId: string | null | undefined;
        const rawChatId = args.chatId ?? args.threadId;
        if (rawChatId !== undefined) {
          threadId = resolveScheduleThreadId(rawChatId);
          if (rawChatId.trim().toLowerCase() === 'self' && !threadId) {
            return fail(
              new Error(
                'chatId=self needs this chat id (SIDEBOARD_THREAD_ID or SIDEBOARD_ORCHESTRATOR_THREAD_ID)',
              ),
            );
          }
        }
        const schedule = updateSchedule(args.id, {
          prompt: args.prompt,
          name: args.name,
          when,
          threadId,
          agent: args.agent,
          enabled: args.enabled,
          model: args.model,
          archiveChat: args.archiveChat,
        });
        return text({ schedule });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'delete_schedule',
    'Delete an automation by id.',
    { id: z.string() },
    async ({ id }) => {
      try {
        deleteSchedule(id);
        return text({ ok: true, id });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'run_schedule',
    'Fire an automation now, ignoring nextRunAt. Queues the prompt on its chat or starts a new Global chat.',
    { id: z.string() },
    async ({ id }) => {
      try {
        if (!getSchedule(id)) {
          return fail(new Error(`Automation not found: ${id}`));
        }
        const schedule = await fireSchedule(id);
        return text({ schedule });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
