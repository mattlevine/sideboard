import type {
  CommandAutomationView,
  CommandDraft,
  CommandProposalView,
  ScheduledTask,
  ScheduleWhen,
} from '@sideboard-ai/core';
import { emptyForm, toDatetimeLocal, whenFromForm, type CadenceForm } from './automation-form';

export const COMMAND_EVERY_OPTIONS = ['5m', '15m', '1h', '6h', '1d'] as const;

export interface CommandFormState extends CadenceForm {
  name: string;
  command: string;
  cwd: string;
  threadId: string;
  /** One path per line. */
  stateFiles: string;
  /** One NAME=value per line. */
  variables: string;
  /** A saved key has no value here: typing one replaces it. */
  keys: Array<{ name: string; value: string; saved: boolean }>;
  timeoutMinutes: string;
  enabled: boolean;
}

/** What the editor is open on: a row being changed, or a proposal being reviewed. */
export interface CommandEditing {
  form: CommandFormState;
  id: string | null;
  proposalId: string | null;
  /** What an agent proposes to change, when reviewing that. */
  changes?: string[];
  /** The automation is a prompt automation now. */
  fromPrompt?: boolean;
}

function cadence(when?: ScheduleWhen): CadenceForm {
  const { kind, atLocal, every, cron, days, time, tz } = emptyForm();
  const base: CadenceForm = { kind, atLocal, every, cron, days, time, tz };
  if (!when) return { ...base, every: '5m' };
  if (when.kind === 'once') return { ...base, kind: 'once', atLocal: toDatetimeLocal(when.at) };
  if (when.kind === 'every') return { ...base, kind: 'every', every: when.every };
  if (when.kind === 'cron') return { ...base, kind: 'cron', cron: when.expr, tz: when.tz ?? base.tz };
  if (when.kind === 'weekly') {
    return { ...base, kind: 'weekly', days: when.days, time: when.time, tz: when.tz ?? base.tz };
  }
  return base;
}

const savedKeys = (names: readonly string[] = []) => names.map((name) => ({ name, value: '', saved: true }));

const variableLines = (variables: Record<string, string> = {}) =>
  Object.entries(variables)
    .map(([name, value]) => `${name}=${value}`)
    .join('\n');

function blankForm(): CommandFormState {
  return {
    ...cadence(),
    name: '',
    command: '',
    cwd: '',
    stateFiles: '',
    variables: '',
    keys: [],
    threadId: '',
    timeoutMinutes: '10',
    enabled: true,
  };
}

export function newCommand(): CommandEditing {
  return { id: null, proposalId: null, form: blankForm() };
}

export function editCommand(row: CommandAutomationView): CommandEditing {
  return {
    id: row.id,
    proposalId: null,
    form: {
      ...cadence(row.when),
      name: row.name,
      command: row.command,
      cwd: row.cwd,
      stateFiles: row.stateFiles.join('\n'),
      variables: variableLines(row.variables),
      keys: savedKeys(row.keyNames),
      threadId: row.threadId,
      timeoutMinutes: String(row.timeoutMinutes),
      enabled: row.enabled,
    },
  };
}

/** A new one, or the automation as the proposal would leave it. `row` is that automation. */
export function reviewProposal(proposal: CommandProposalView, row?: CommandAutomationView): CommandEditing {
  const { draft } = proposal;
  return {
    id: proposal.targetId,
    proposalId: proposal.id,
    ...(proposal.kind === 'change' ? { changes: proposal.lines } : {}),
    ...(proposal.targetId && !row ? { fromPrompt: true } : {}),
    form: {
      ...cadence(draft.when),
      name: draft.name ?? '',
      command: draft.command ?? '',
      cwd: draft.cwd ?? '',
      stateFiles: (draft.stateFiles ?? []).join('\n'),
      variables: variableLines(draft.variables),
      keys: savedKeys(row?.keyNames),
      threadId: draft.threadId ?? '',
      timeoutMinutes: String(draft.timeoutMinutes ?? 10),
      enabled: draft.enabled !== false,
    },
  };
}

/** Start a command where a prompt automation is: same name, clock and chat. */
export function commandFromPrompt(task: ScheduledTask): CommandEditing {
  return {
    id: task.id,
    proposalId: null,
    fromPrompt: true,
    form: {
      ...blankForm(),
      ...cadence(task.when),
      name: task.name,
      threadId: task.threadId ?? '',
      enabled: task.enabled,
    },
  };
}

function variablesFromLines(text: string): Record<string, string> {
  const entries = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf('=');
      if (at < 1) throw new Error(`Write each variable as NAME=value, not “${line}”`);
      return [line.slice(0, at).trim(), line.slice(at + 1)] as const;
    });
  return Object.fromEntries(entries);
}

export function draftFromCommandForm(form: CommandFormState): CommandDraft {
  return {
    name: form.name,
    command: form.command,
    cwd: form.cwd,
    stateFiles: form.stateFiles.split('\n').map((line) => line.trim()).filter(Boolean),
    variables: variablesFromLines(form.variables),
    keys: form.keys
      .filter((key) => key.name.trim())
      .map((key) => ({ name: key.name.trim(), ...(key.value ? { value: key.value } : {}) })),
    threadId: form.threadId,
    when: whenFromForm(form),
    timeoutMinutes: Number(form.timeoutMinutes),
    enabled: form.enabled,
  };
}
