import { getCommandAutomation, getSchedule, refusedInAgentShell } from '@sideboard-ai/core';
import type { Command } from 'commander';

/** Commands that send to, stop or end the chat they name, by their path. Their first argument names it, or a schedule that does. */
const NAMES_CHAT = new Set(['send', 'stop', 'rm']);
const NAMES_SCHEDULE = new Set(['schedule run', 'schedule enable']);
/** Commands that name the chat with `--thread`. */
const NAMES_THREAD = new Set(['schedule add', 'schedule propose']);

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
  if (NAMES_THREAD.has(at)) return opts.thread ? [opts.thread] : [];
  if (NAMES_SCHEDULE.has(at)) return [(getSchedule(first) ?? getCommandAutomation(first))?.threadId ?? ''];
  return NAMES_CHAT.has(at) ? [first] : [];
}

/** An agent running the CLI is refused the cloud chats the Lead is (docs/system/self-hosted-cloud.md §26.3). */
export function refuseInAgentShell(_program: Command, command: Command): void {
  for (const ref of chatsNamed(command)) {
    const why = ref ? refusedInAgentShell(ref) : null;
    if (why) throw new Error(why);
  }
}
