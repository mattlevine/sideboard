import { commandAutomationRefusal, getSchedule, refusedInAgentShell } from '@sideboard-ai/core';
import type { Command } from 'commander';

/** Commands that send to, stop or end the chat they name, by their path. Their first argument names it, or a schedule that does. */
const NAMES_CHAT = new Set(['send', 'stop', 'rm']);
const NAMES_SCHEDULE = new Set(['schedule run', 'schedule enable']);

function path(command: Command): string {
  const names: string[] = [];
  for (let at: Command | null = command; at?.parent; at = at.parent) names.unshift(at.name());
  return names.join(' ');
}

/** Every chat the command would act on. */
export function chatsNamed(command: Command): string[] {
  const at = path(command);
  const first = command.args[0] ?? '';
  const opts = command.opts<{ to?: string; thread?: string }>();
  if (at === 'send' && opts.to) return String(opts.to).split(',').map((ref) => ref.trim());
  if (at === 'schedule add') return opts.thread ? [opts.thread] : [];
  if (NAMES_SCHEDULE.has(at)) return [getSchedule(first)?.threadId ?? ''];
  return NAMES_CHAT.has(at) ? [first] : [];
}

/**
 * An agent running the CLI is refused the cloud chats the Lead is (docs/system/self-hosted-cloud.md §26.3).
 * No shell changes a command automation: say so rather than "not found".
 */
export function refuseInAgentShell(_program: Command, command: Command): void {
  if (path(command).startsWith('schedule ')) {
    const why = commandAutomationRefusal(command.args[0] ?? '');
    if (why) throw new Error(why);
  }
  for (const ref of chatsNamed(command)) {
    const why = ref ? refusedInAgentShell(ref) : null;
    if (why) throw new Error(why);
  }
}
