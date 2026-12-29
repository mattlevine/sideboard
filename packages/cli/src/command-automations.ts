/**
 * Command automations from the CLI: list them, propose one or a change, and ask
 * the app to run one. No command here saves or deletes one.
 */
import {
  COMMAND_PROPOSED_HINT,
  formatScheduleWhen,
  getCommandAutomation,
  listCommandAutomations,
  listSchedules,
  parseWeeklyDays,
  proposeCommandAutomation,
  proposeCommandChange,
  proposeCommandDelete,
  requestCommandRun,
  resolveScheduleThreadId,
  type CommandChanges,
  type ScheduleWhen,
} from '@sideboard-ai/core';
import chalk from 'chalk';
import type { Command } from 'commander';

export interface CadenceOptions {
  at?: string;
  every?: string;
  time?: string;
  days?: string;
  cron?: string;
  tz?: string;
}

/** The cadence the options name; undefined when they name none. */
export function whenFromOptions(opts: CadenceOptions): ScheduleWhen | undefined {
  const time = opts.time ? String(opts.time) : '';
  const cadence = [opts.at, opts.every, opts.cron, time].filter(Boolean);
  if (opts.days && !time) {
    throw new Error('--days needs --time (HH:mm), for example --time 07:30 --days weekdays');
  }
  if (cadence.length > 1) throw new Error('Pass exactly one of --at, --every, --time, or --cron');
  const tz = opts.tz ? String(opts.tz) : undefined;
  if (opts.at) return { kind: 'once', at: String(opts.at) };
  if (opts.every) return { kind: 'every', every: String(opts.every) };
  if (time) return { kind: 'weekly', time, days: parseWeeklyDays(opts.days ? String(opts.days) : 'daily'), tz };
  return opts.cron ? { kind: 'cron', expr: String(opts.cron), tz } : undefined;
}

export function printAutomations(): void {
  const commands = listCommandAutomations();
  for (const row of commands) {
    const on = row.enabled ? chalk.green('on ') : chalk.dim('off');
    console.log(`${row.id.slice(0, 8)}  ${on}  ${formatScheduleWhen(row.when)}  command  ${row.name}`);
  }
  const rows = listSchedules();
  if (rows.length === 0) {
    if (!commands.length) console.log(chalk.dim('No automations'));
    return;
  }
  for (const row of rows) {
    const target = row.threadId ? row.threadId.slice(0, 8) : 'new chat';
    const on = row.enabled ? chalk.green('on ') : chalk.dim('off');
    console.log(
      `${row.id.slice(0, 8)}  ${on}  ${formatScheduleWhen(row.when)}  next ${row.nextRunAt}  ${target}  ${row.name}`,
    );
    const latest = row.runs[0];
    if (latest) {
      const detail = latest.error ? chalk.red(latest.error) : chalk.green('ok');
      const chat = latest.threadId ? chalk.dim(`  ${latest.threadId.slice(0, 8)}`) : '';
      console.log(`${chalk.dim(`         last ${latest.at}  `)}${detail}${chat}`);
      if (row.runs.length > 1) console.log(chalk.dim(`         ${row.runs.length} runs kept`));
    } else if (row.lastError) {
      console.log(chalk.red(`         ${row.lastError}`));
    }
  }
}

const proposed = () => console.log(chalk.yellow(COMMAND_PROPOSED_HINT));

/** True when `id` is a command automation, which these commands only propose for or ask to run. */
export function handledAsCommand(id: string, action: 'enable' | 'disable' | 'rm' | 'run'): boolean {
  const row = getCommandAutomation(id);
  if (!row) return false;
  if (action === 'run') {
    requestCommandRun(row.id);
    console.log('Asked Sideboard.app to run it. It runs the confirmed version if the app is open.');
    return true;
  }
  if (action === 'rm') proposeCommandDelete(row.id);
  else proposeCommandChange(row.id, { enabled: action === 'enable' });
  proposed();
  return true;
}

interface ProposeOptions extends CadenceOptions {
  command?: string;
  cwd?: string;
  stateFile?: string[];
  var?: string[];
  thread?: string;
  timeout?: string;
  name?: string;
}

function variablesFrom(pairs: string[] | undefined): Record<string, string> | undefined {
  if (!pairs) return undefined;
  return Object.fromEntries(
    pairs.map((pair) => {
      const at = pair.indexOf('=');
      if (at < 1) throw new Error(`--var takes NAME=value, not ${pair}`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }),
  );
}

export function registerCommandProposals(schedule: Command): void {
  schedule
    .command('propose')
    .argument('[id]', 'automation to change; omit for a new one')
    .description('Suggest a no-model command automation, or a change to one, for you to confirm in Sideboard.app')
    .option('--command <command>', 'program and arguments, run without a shell')
    .option('--cwd <folder>', 'working folder')
    .option('--state-file <path...>', 'files the command writes to remember what it has seen')
    .option('--var <name=value...>', 'non-secret environment')
    .option('--thread <id>', 'chat that receives the output')
    .option('--timeout <minutes>', 'time limit for each attempt')
    .option('--name <name>', 'short label')
    .option('--at <iso>', 'one-shot ISO datetime')
    .option('--every <duration>', 'interval (5m, 1h, 1d)')
    .option('--time <hh:mm>', 'clock time (24-hour). Daily if --days is omitted')
    .option('--days <list>', 'daily, weekdays, weekends, or mon,wed,fri')
    .option('--cron <expr>', '5-field cron')
    .option('--tz <iana>', 'timezone for --cron or --time')
    .action((id: string | undefined, opts: ProposeOptions) => {
      const threadId = resolveScheduleThreadId(opts.thread);
      const changes: CommandChanges = {
        name: opts.name,
        command: opts.command,
        cwd: opts.cwd,
        stateFiles: opts.stateFile,
        variables: variablesFrom(opts.var),
        threadId: threadId ?? undefined,
        timeoutMinutes: opts.timeout === undefined ? undefined : Number(opts.timeout),
        when: whenFromOptions(opts),
      };
      if (id) proposeCommandChange(id, changes);
      else {
        const { command, cwd, when } = changes;
        if (!command || !cwd || !when) throw new Error('A new command automation needs --command, --cwd and a cadence');
        proposeCommandAutomation({ ...changes, command, cwd, when });
      }
      proposed();
    });
}
