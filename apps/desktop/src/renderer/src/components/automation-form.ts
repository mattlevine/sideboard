import type {
  Autonomy,
  ScheduledTask,
  ScheduleWhen,
  ThinkingEffort,
  ThreadAttachment,
} from '@sideboard-ai/core';
import { ORCHESTRATOR_AGENT_KINDS } from '@sideboard/orchestrator-capable';
import type { ScheduleThisPrefill } from '../lib/schedule-this';
import type { ThreadDefaults } from '../lib/thread-defaults';

type OrchestratorAgent = (typeof ORCHESTRATOR_AGENT_KINDS)[number];

export type CadenceKind = ScheduleWhen['kind'];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export function toDatetimeLocal(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultOnceLocal(): string {
  return toDatetimeLocal(new Date(Date.now() + 60 * 60_000).toISOString());
}

export interface FormState {
  name: string;
  prompt: string;
  kind: CadenceKind;
  atLocal: string;
  every: string;
  cron: string;
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** HH:mm */
  time: string;
  tz: string;
  threadId: string;
  /** The project the person's cloud checks out; '' for none. */
  projectPath: string;
  /** Archive a new chat when the run finishes. */
  archiveChat: boolean;
  agent: OrchestratorAgent;
  model: string | null;
  effort: ThinkingEffort;
  fast: boolean;
  planMode: boolean;
  autonomy: Autonomy;
  attachments: ThreadAttachment[];
  enabled: boolean;
}

const FALLBACK_DEFAULTS: ThreadDefaults = {
  agent: 'claude',
  model: null,
  effort: 'high',
  fast: false,
  autonomy: 'full',
};

export function orchestratorAgent(agent: string | null | undefined): OrchestratorAgent {
  return (ORCHESTRATOR_AGENT_KINDS as readonly string[]).includes(agent ?? '')
    ? (agent as OrchestratorAgent)
    : 'claude';
}

function composerFrom(
  defaults: ThreadDefaults,
  row?: ScheduledTask,
): Pick<
  FormState,
  'agent' | 'model' | 'effort' | 'fast' | 'planMode' | 'autonomy' | 'attachments'
> {
  return {
    agent: orchestratorAgent(row?.agent ?? defaults.agent),
    model: row ? row.model : defaults.model,
    effort: row?.effort ?? defaults.effort,
    fast: row?.fast ?? defaults.fast,
    planMode: row?.planMode ?? false,
    autonomy: row?.autonomy ?? defaults.autonomy,
    attachments: row?.attachments ?? [],
  };
}

export function emptyForm(defaults: ThreadDefaults = FALLBACK_DEFAULTS): FormState {
  return {
    name: '',
    prompt: '',
    kind: 'every',
    atLocal: defaultOnceLocal(),
    every: '1h',
    cron: '0 9 * * *',
    days: [1, 2, 3, 4, 5],
    time: '08:00',
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    threadId: '',
    projectPath: '',
    archiveChat: true,
    enabled: true,
    ...composerFrom(defaults),
  };
}

/** Daily interval, with the clock time filled in if they switch to weekly. */
export function formFromScheduleThis(
  prefill: ScheduleThisPrefill,
  defaults: ThreadDefaults = FALLBACK_DEFAULTS,
): FormState {
  const base = emptyForm(defaults);
  return {
    ...base,
    prompt: prefill.prompt,
    kind: 'every',
    every: prefill.every,
    time: prefill.time,
    threadId: prefill.threadId,
    agent: orchestratorAgent(prefill.agent),
    model: prefill.model,
    effort: prefill.effort,
    fast: prefill.fast,
    planMode: prefill.planMode,
    autonomy: prefill.autonomy,
    archiveChat: true,
  };
}

export function formFromTask(row: ScheduledTask, defaults: ThreadDefaults): FormState {
  return {
    name: row.name,
    prompt: row.prompt,
    kind: row.when.kind,
    atLocal: row.when.kind === 'once' ? toDatetimeLocal(row.when.at) : defaultOnceLocal(),
    every: row.when.kind === 'every' ? row.when.every : '1h',
    cron: row.when.kind === 'cron' ? row.when.expr : '0 9 * * *',
    days: row.when.kind === 'weekly' ? row.when.days : [1, 2, 3, 4, 5],
    time: row.when.kind === 'weekly' ? row.when.time : '08:00',
    tz:
      (row.when.kind === 'cron' || row.when.kind === 'weekly') && row.when.tz
        ? row.when.tz
        : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    threadId: row.threadId ?? '',
    projectPath: row.projectPath ?? '',
    archiveChat: row.archiveChat !== false,
    enabled: row.enabled,
    ...composerFrom(defaults, row),
  };
}

/** The clock fields a prompt and a command automation share. */
export type CadenceForm = Pick<FormState, 'kind' | 'atLocal' | 'every' | 'cron' | 'days' | 'time' | 'tz'>;

export function whenFromForm(form: CadenceForm): ScheduleWhen {
  if (form.kind === 'once') {
    const at = new Date(form.atLocal);
    if (Number.isNaN(at.getTime())) throw new Error('Pick a valid date and time');
    return { kind: 'once', at: at.toISOString() };
  }
  if (form.kind === 'every') return { kind: 'every', every: form.every };
  if (form.kind === 'ticket-assigned') return { kind: 'ticket-assigned' };
  if (form.kind === 'weekly') {
    const match = form.time.trim().match(/^([01]\d|2[0-3]):([0-5]\d)/);
    if (!match) throw new Error('Use a time like 07:30');
    const days = [...new Set(form.days.filter((day) => day >= 0 && day <= 6))].sort(
      (a, b) => a - b,
    );
    if (!days.length) throw new Error('Pick at least one day');
    return {
      kind: 'weekly',
      days,
      time: `${match[1]}:${match[2]}`,
      tz: form.tz.trim() || undefined,
    };
  }
  return { kind: 'cron', expr: form.cron.trim(), tz: form.tz.trim() || undefined };
}
