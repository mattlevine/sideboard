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
import {
  COMMAND_PERSON_ONLY,
  commandAutomationRefusal,
  listCommandAutomations,
} from '../store/command-automations.js';
import { proposeCommandAutomation } from '../store/command-proposals.js';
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

/** Command automations as agents see them: read only. */
function commandRows() {
  return listCommandAutomations().map(({ seal: _seal, pendingRun: _pendingRun, envKeys: _envKeys, ...row }) => row);
}

function refuseCommand(id: string) {
  const why = commandAutomationRefusal(id);
  return why ? fail(new Error(why)) : null;
}

/**
 * Local schedule tools (worktree + orchestration). Jobs persist in
 * schedules.json and fire from the desktop host via send / startOrchestration.
 */
export function registerScheduleTools(server: McpServer): void {
  server.tool(
    'list_schedules',
    'List local automations with recent runs ({at, threadId, error}). A run delayed by sleep is not a failure.',
    {},
    async () => {
      try {
        const commands = commandRows();
        return text({
          schedules: listSchedules(),
          ...(commands.length ? { commandAutomations: commands, note: COMMAND_PERSON_ONLY } : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'create_schedule',
    'Create a local automation: when due, it sends prompt to chatId, or to a new Global orchestration chat (archived after the run unless archiveChat=false). Pass one of at, every, time, or cron. Fires only while Sideboard.app runs; a future job keeps the Mac awake. With command and cwd it only proposes a no-model command automation, which the person confirms in Sideboard.',
    {
      prompt: z.string().optional(),
      command: z.string().optional().describe('Shell command to propose instead of a prompt'),
      cwd: z.string().optional().describe('Absolute working folder for command'),
      stateFiles: z.array(z.string()).optional().describe('Files command writes to remember what it has seen'),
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
        .describe('IANA timezone'),
      archiveChat: z.boolean().optional(),
      chatId: z
        .string()
        .optional()
        .describe(
          'Chat id or "self"; archiving that chat removes the job.',
        ),
      threadId: z
        .string()
        .optional(),
      agent: z
        .enum(['claude', 'cursor', 'codex', 'opencode'])
        .optional(),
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
        if (args.command !== undefined) {
          const proposal = proposeCommandAutomation({
            name: args.name,
            command: args.command,
            cwd: args.cwd ?? '',
            stateFiles: args.stateFiles,
            threadId,
            when,
            proposedBy: resolveScheduleThreadId('self'),
          });
          return text({
            proposal,
            hint: 'Proposed, not scheduled. Ask the person to open Sideboard → Automations, review it and confirm. Nothing runs until they do.',
          });
        }
        const schedule = createSchedule({
          name: args.name,
          prompt: args.prompt ?? '',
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
    'Update an automation; omitted fields stay. One of at, every, or cron replaces the cadence; time and days make it weekly.',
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
        .optional(),
      agent: z.enum(['claude', 'cursor', 'codex', 'opencode']).optional(),
      model: z.string().optional(),
      enabled: z.boolean().optional(),
    },
    async (args) => {
      try {
        const refused = refuseCommand(args.id);
        if (refused) return refused;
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
        const refused = refuseCommand(id);
        if (refused) return refused;
        deleteSchedule(id);
        return text({ ok: true, id });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'run_schedule',
    'Fire an automation now.',
    { id: z.string() },
    async ({ id }) => {
      try {
        const refused = refuseCommand(id);
        if (refused) return refused;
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
