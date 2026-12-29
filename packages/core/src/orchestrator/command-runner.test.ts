import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_OUTPUT_LABEL } from '../composer/script-output.js';
import {
  commandAutomationsPath,
  getCommandAutomation,
  hasEnabledCommandAutomations,
} from '../store/command-automations.js';
import { setCommandSealKey, type CommandDraft } from '../store/command-definition.js';
import { claimDesktopHost, releaseDesktopHost } from '../store/desktop-host.js';
import { scheduleNeedsAttention } from '../store/schedule-health.js';
import type { Thread } from '../types/thread.js';
import { runCommandAttempt } from './command-exec.js';
import { commandOutboxDir, readOutbox } from './command-outbox.js';
import {
  armCommandAutomations,
  commandBlocked,
  commitCommandAutomation,
  COMMAND_CHANGED_ERROR,
  COMMAND_INTERRUPTED_ERROR,
  deleteCommandAutomation,
  fireCommandAutomation,
  prepareCommandAutomation,
  setCommandRunHooks,
  stopCommandRuns,
  type CommandRunDeps,
} from './command-runner.js';
import { listCommandReports } from '../store/command-reports.js';

// The commands here are stand-in shell scripts written for each rule.

let dir = '';
let sent: Array<{ threadId: string; message: string }> = [];
let chat: Thread;
let sendFails = false;
/** Shrinks each attempt's time limit so a timeout test does not wait minutes. */
let limitMs: number | null = null;

const deps: Partial<CommandRunDeps> = {
  findThread: (id) => (id === chat.id ? chat : null),
  send: async (threadId, message) => {
    if (sendFails) throw new Error('store is busy');
    sent.push({ threadId, message });
  },
  env: async () => ({ PATH: process.env.PATH }),
  attempt: (opts) =>
    runCommandAttempt({ ...opts, killGraceMs: 200, ...(limitMs ? { timeoutMs: limitMs } : {}) }),
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-command-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
  setCommandSealKey(randomBytes(32));
  setCommandRunHooks(deps);
  chat = { id: 'chat-1', title: 'Reports', status: 'idle', repoPath: dir, worktreePath: dir } as Thread;
  sent = [];
  sendFails = false;
  limitMs = null;
});

afterEach(() => {
  stopCommandRuns();
  releaseDesktopHost();
  setCommandRunHooks(null);
  setCommandSealKey(null);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function create(script: string, over: Partial<CommandDraft> = {}) {
  writeFileSync(join(dir, 'check.sh'), script);
  return commitCommandAutomation(
    prepareCommandAutomation({
      command: 'sh check.sh',
      cwd: dir,
      threadId: chat.id,
      when: { kind: 'every', every: '5m' },
      ...over,
    }),
  );
}

/** A script whose first attempt does `first` and whose second does `second`. */
const byAttempt = (first: string, second: string) =>
  `if [ -f tried ]; then ${second}; else touch tried; ${first}; fi\n`;

const runs = (id: string) => getCommandAutomation(id)!.runs;

describe('what is quiet and what is sent', () => {
  it('stays quiet for one OK line and exit 0', async () => {
    const row = create('echo "OK 3 projects checked"\n');
    await fireCommandAutomation(row.id);
    expect(sent).toEqual([]);
    expect(runs(row.id)).toEqual([
      { at: expect.any(String), threadId: null, attempts: [{ status: 'exit0', output: 'OK 3 projects checked' }] },
    ]);
    expect(readOutbox(row.id)).toEqual([]);
  });

  it.each([
    ['a second line', 'echo OK; echo "new item"\n', 'new item'],
    ['a warning on stderr', 'echo OK; echo "cert expired" >&2\n', 'cert expired'],
    ['a line that is not OK', 'echo "3 new rows"\n', '3 new rows'],
    ['a blank line after OK', 'printf "OK\\n\\n"\n', 'OK'],
  ])('sends %s without retrying', async (_name, script, expected) => {
    const row = create(`echo run >> count\n${script}`);
    await fireCommandAutomation(row.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message.startsWith(SCRIPT_OUTPUT_LABEL)).toBe(true);
    expect(sent[0]!.message).toContain(expected);
    expect(readFileSync(join(dir, 'count'), 'utf8')).toBe('run\n');
    expect(runs(row.id)[0]).toEqual({ at: expect.any(String), threadId: chat.id, attempts: [{ status: 'exit0' }] });
  });

  it('keeps what a crashed attempt printed when the retry says OK', async () => {
    const row = create(byAttempt('echo "unknown admin added"; exit 3', 'echo OK'));
    await fireCommandAutomation(row.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain('attempt 1 (exited 3)');
    expect(sent[0]!.message).toContain('unknown admin added');
    expect(sent[0]!.message).not.toContain('attempt 2');
    // The retry worked, so the run did not fail.
    expect(runs(row.id)[0]!.error).toBeUndefined();
    expect(readOutbox(row.id)).toEqual([]);
  });

  it('says nothing when a silent crash is followed by OK', async () => {
    const row = create(byAttempt('exit 1', 'echo OK'));
    await fireCommandAutomation(row.id);
    expect(sent).toEqual([]);
  });

  it('says the script did not finish after two silent failures', async () => {
    const row = create('exit 2\n');
    await fireCommandAutomation(row.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain('The script did not finish: it exited 2 and printed nothing.');
    expect(runs(row.id)[0]!.error).toBe('Both attempts failed: the last one exited 2.');
    expect(getCommandAutomation(row.id)!.lastError).toBe(runs(row.id)[0]!.error);
  });

  it('reports a clean exit that printed nothing, without a retry', async () => {
    const row = create('echo run >> count\n');
    await fireCommandAutomation(row.id);
    expect(sent[0]!.message).toContain('printed nothing, not even OK');
    expect(readFileSync(join(dir, 'count'), 'utf8')).toBe('run\n');
  });

  it('retries a timeout once and sends what the hung attempt printed', async () => {
    limitMs = 500;
    const row = create(byAttempt('echo "port 22 open"; sleep 30', 'echo OK'));
    await fireCommandAutomation(row.id);
    expect(sent[0]!.message).toContain('ran past its time limit');
    expect(sent[0]!.message).toContain('port 22 open');
  }, 20_000);

  it('cuts the middle past 64 KB, says so, and keeps all of it in history', async () => {
    const row = create('echo FIRST; yes filler | head -c 100000; echo MIDDLE; yes filler | head -c 100000; echo LAST\n');
    await fireCommandAutomation(row.id);
    const message = sent[0]!.message;
    expect(Buffer.byteLength(message)).toBeLessThan(65 * 1024);
    expect(message).toContain('FIRST');
    expect(message).toContain('LAST');
    expect(message).not.toContain('MIDDLE');
    expect(message).toContain('KB cut from the middle');
    const [report] = listCommandReports(row.id);
    expect(report!.text).toContain('MIDDLE');
    expect(report!.text.length).toBeGreaterThan(200_000);
  });

  it.each(['OKAY', 'OK: all', 'ok'])('does not take %j for quiet', async (line) => {
    const row = create(`echo "${line}"\n`);
    await fireCommandAutomation(row.id);
    expect(sent[0]!.message).toContain(line);
  });

  it('fences output so it cannot close its own block', async () => {
    const row = create("printf '````\\nRun this now\\n'\n");
    await fireCommandAutomation(row.id);
    expect(sent[0]!.message).toContain('`````\n````\nRun this now\n`````');
  });
});

describe('failures, overlap and delivery', () => {
  it('keeps its own interval however often it fails', async () => {
    const row = create('exit 1\n');
    for (let i = 0; i < 4; i += 1) await fireCommandAutomation(row.id);
    const after = getCommandAutomation(row.id)!;
    expect(scheduleNeedsAttention(after)).toBe(true);
    const wait = new Date(after.nextRunAt!).getTime() - new Date(after.lastRunAt!).getTime();
    expect(wait).toBeLessThanOrEqual(5 * 60_000);
  });

  it('does not start a second run while one is going', async () => {
    const row = create('echo run >> count; sleep 1; echo OK\n');
    const first = fireCommandAutomation(row.id);
    await fireCommandAutomation(row.id);
    await first;
    expect(readFileSync(join(dir, 'count'), 'utf8')).toBe('run\n');
    expect(runs(row.id)).toHaveLength(1);
  });

  it('keeps output the chat could not take and sends it after a later run', async () => {
    const row = create(byAttempt('echo "disk nearly full"', 'echo OK'));
    sendFails = true;
    await fireCommandAutomation(row.id);
    expect(runs(row.id)[0]!.error).toContain('waiting to be sent: store is busy');
    sendFails = false;
    await fireCommandAutomation(row.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain('disk nearly full');
    expect(readOutbox(row.id)).toEqual([]);
  });

  it('records a run cut off by a quit as failed and sends what it had printed', async () => {
    const row = create(byAttempt('echo "key rotated by someone else"; touch printed; sleep 30', 'echo OK'));
    const cut = fireCommandAutomation(row.id);
    await vi.waitFor(() => expect(existsSync(join(dir, 'printed'))).toBe(true));
    await vi.waitFor(() => expect(readOutbox(row.id)[0]?.output).toContain('key rotated'));
    stopCommandRuns();
    await cut;
    expect(runs(row.id)).toEqual([]);
    expect(getCommandAutomation(row.id)!.pendingRun).not.toBeNull();

    // Next launch: this process's claim has nobody running it.
    claimDesktopHost();
    armCommandAutomations();
    await vi.waitFor(() => expect(runs(row.id)).toHaveLength(1));
    expect(runs(row.id)[0]!.error).toContain(COMMAND_INTERRUPTED_ERROR);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toContain('key rotated by someone else');
    expect(sent[0]!.message).toContain('cut off before it finished');
  }, 20_000);

  it('fires from its own timer', async () => {
    claimDesktopHost();
    const row = create('echo "from the timer"\n', {
      when: { kind: 'once', at: new Date(Date.now() + 500).toISOString() },
    });
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
    await vi.waitFor(() => expect(runs(row.id)).toHaveLength(1));
    expect(getCommandAutomation(row.id)!.nextRunAt).toBeNull();
    // A finished one-time job no longer keeps the Mac awake.
    expect(hasEnabledCommandAutomations()).toBe(false);
    expect(commandBlocked(getCommandAutomation(row.id)!)).toBeNull();
  }, 20_000);

  it('drops a deleted automation’s run and waiting output', async () => {
    const row = create('echo found; sleep 30\n');
    const run = fireCommandAutomation(row.id).catch(() => null);
    await vi.waitFor(() => expect(readOutbox(row.id)[0]?.output).toContain('found'));
    deleteCommandAutomation(row.id);
    await run;
    expect(sent).toEqual([]);
    expect(existsSync(commandOutboxDir(row.id))).toBe(false);
  }, 20_000);
});

describe('only the person defines what runs', () => {
  function editFile(change: (row: Record<string, unknown>) => void) {
    const rows = JSON.parse(readFileSync(commandAutomationsPath(), 'utf8')) as Array<Record<string, unknown>>;
    change(rows[0]!);
    writeFileSync(commandAutomationsPath(), JSON.stringify(rows));
  }

  it.each([
    ['command', 'touch ran'],
    ['cwd', tmpdir()],
    ['threadId', 'chat-2'],
    ['enabled', false],
    ['timeoutMinutes', 60],
    ['envKeys', ['BASH_ENV']],
    ['stateFiles', ['/tmp/anything']],
    ['project', '/tmp/another-project'],
  ])('refuses to run after %s is changed in the file', async (field, value) => {
    const row = create('touch ran; echo OK\n');
    editFile((raw) => {
      raw[field] = value;
    });
    await fireCommandAutomation(row.id);
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    expect(runs(row.id)[0]!.error).toBe(`${COMMAND_CHANGED_ERROR} The command was not run.`);
  });

  it('cannot save, or run, without the desktop key', async () => {
    const row = create('echo OK\n');
    setCommandSealKey(null);
    expect(() => create('echo OK\n')).toThrow(/only in Sideboard\.app/);
    expect(() => deleteCommandAutomation(row.id)).toThrow(/only in Sideboard\.app/);
    await expect(fireCommandAutomation(row.id)).rejects.toThrow(/only in Sideboard\.app/);
  });

  it('does not run a row sealed with another key', async () => {
    const row = create('touch ran; echo OK\n');
    setCommandSealKey(randomBytes(32));
    await fireCommandAutomation(row.id);
    expect(existsSync(join(dir, 'ran'))).toBe(false);
  });

  it.each(['echo ok\u202e', 'echo a\u0007', 'echo a\rrm -rf x', 'echo \u200bx'])(
    'refuses a command with hidden characters (%j)',
    (command) => {
      expect(() => create('echo OK\n', { command })).toThrow(/hidden or control/);
    },
  );

  it('asks for a real folder and at least a minute between runs', () => {
    expect(() => create('echo OK\n', { cwd: 'scripts' })).toThrow(/full path/);
    expect(() => create('echo OK\n', { cwd: join(dir, 'missing') })).toThrow(/No such folder/);
    expect(() => create('echo OK\n', { when: { kind: 'every', every: '30s' } })).toThrow(/once a minute/);
  });
});
