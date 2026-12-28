import type { CommandAutomationView, CommandDraft, CommandProposal, ScheduleWhen } from '@sideboard-ai/core';
import { emptyForm, toDatetimeLocal, whenFromForm, type CadenceForm } from './automation-form';

export const COMMAND_EVERY_OPTIONS = ['5m', '15m', '1h', '6h', '1d'] as const;

export interface CommandFormState extends CadenceForm {
  name: string;
  command: string;
  cwd: string;
  threadId: string;
  /** One path per line. */
  stateFiles: string;
  timeoutMinutes: string;
  enabled: boolean;
}

/** What the editor is open on: a row being changed, or a proposal being reviewed. */
export interface CommandEditing {
  form: CommandFormState;
  id: string | null;
  proposalId: string | null;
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

export function newCommand(): CommandEditing {
  return {
    id: null,
    proposalId: null,
    form: {
      ...cadence(),
      name: '',
      command: '',
      cwd: '',
      stateFiles: '',
      threadId: '',
      timeoutMinutes: '10',
      enabled: true,
    },
  };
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
      threadId: row.threadId,
      timeoutMinutes: String(row.timeoutMinutes),
      enabled: row.enabled,
    },
  };
}

export function reviewProposal(proposal: CommandProposal): CommandEditing {
  return {
    id: null,
    proposalId: proposal.id,
    form: {
      ...cadence(proposal.when),
      name: proposal.name,
      command: proposal.command,
      cwd: proposal.cwd,
      stateFiles: (proposal.stateFiles ?? []).join('\n'),
      threadId: proposal.threadId ?? '',
      timeoutMinutes: '10',
      enabled: true,
    },
  };
}

export function draftFromCommandForm(form: CommandFormState): CommandDraft {
  return {
    name: form.name,
    command: form.command,
    cwd: form.cwd,
    stateFiles: form.stateFiles.split('\n').map((line) => line.trim()).filter(Boolean),
    threadId: form.threadId,
    when: whenFromForm(form),
    timeoutMinutes: Number(form.timeoutMinutes),
    enabled: form.enabled,
  };
}
