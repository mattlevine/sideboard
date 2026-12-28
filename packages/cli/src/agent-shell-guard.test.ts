import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { refuseInAgentShell } from './agent-shell-guard.js';

vi.mock('@sideboard-ai/core', () => ({
  getSchedule: (id: string) => (id === 'job' ? { threadId: 'theirs' } : null),
  getCommandAutomation: (id: string) => (id === 'cmd' ? { threadId: 'theirs' } : null),
  refusedInAgentShell: (ref: string) => (ref === 'theirs' ? 'agents cannot read it' : null),
}));

/** The commands as index.ts declares them, with actions that only record that they ran. */
function run(argv: string[]): { ran: boolean; refused: string | null } {
  let ran = false;
  const action = () => void (ran = true);
  const program = new Command().hook('preAction', refuseInAgentShell).exitOverride();
  program.command('send').argument('[thread]').argument('[prompt]').option('--to <refs>').action(action);
  program.command('stop').argument('<thread>').action(action);
  program.command('rm').argument('<thread>').action(action);
  const schedule = program.command('schedule');
  schedule.command('add').option('--thread <id>').action(action);
  schedule.command('run').argument('<id>').action(action);
  schedule.command('enable').argument('<id>').action(action);
  schedule.command('disable').argument('<id>').action(action);
  schedule.command('propose').argument('[id]').option('--thread <id>').action(action);
  program.command('project').command('rm').argument('<path>').action(action);
  try {
    program.parse(argv, { from: 'user' });
    return { ran, refused: null };
  } catch (err) {
    return { ran, refused: (err as Error).message };
  }
}

describe('the CLI from an agent’s shell', () => {
  it('refuses every command that names a cloud chat the agent may not touch, before it runs', () => {
    for (const argv of [['send', 'theirs', 'hi'], ['send', 'hi', '--to', 'mine,theirs'], ['stop', 'theirs'], ['rm', 'theirs'], ['schedule', 'add', '--thread', 'theirs'], ['schedule', 'run', 'job'], ['schedule', 'enable', 'job']]) {
      expect(run(argv), argv.join(' ')).toEqual({ ran: false, refused: 'agents cannot read it' });
    }
  });

  it('guards the chat a command automation reports to, and one a proposal names', () => {
    for (const argv of [['schedule', 'run', 'cmd'], ['schedule', 'propose', '--thread', 'theirs']]) {
      expect(run(argv), argv.join(' ')).toEqual({ ran: false, refused: 'agents cannot read it' });
    }
    // Turning one off only proposes, and sends nothing to the chat.
    expect(run(['schedule', 'disable', 'cmd'])).toEqual({ ran: true, refused: null });
  });

  it('leaves the rest alone', () => {
    for (const argv of [['send', 'mine', 'theirs'], ['stop', 'mine'], ['schedule', 'disable', 'job'], ['project', 'rm', 'theirs']]) {
      expect(run(argv), argv.join(' ')).toEqual({ ran: true, refused: null });
    }
  });
});
