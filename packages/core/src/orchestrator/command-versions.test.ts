import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commandAutomationsPath,
  getCommandAutomation,
  listCommandAutomations,
} from '../store/command-automations.js';
import { setCommandSealKey, type CommandDraft } from '../store/command-definition.js';
import { commandKeysPath, readCommandKeys } from '../store/command-keys.js';
import { proposeCommandChange, proposeCommandDelete } from '../store/command-proposals.js';
import { listCommandReports } from '../store/command-reports.js';
import { requestCommandRun } from '../store/command-run-requests.js';
import { listPreviousKinds } from '../store/command-versions.js';
import { claimDesktopHost, releaseDesktopHost } from '../store/desktop-host.js';
import { createSchedule, getSchedule, listSchedules } from '../store/schedules.js';
import { createEmptyThread, deleteThreadRecord, findThreadByRef, writeThread } from '../store/thread-store.js';
import { runCommandAttempt } from './command-exec.js';
import { commitRestore, prepareRestore } from './command-restore.js';
import {
  armCommandAutomations,
  commitCommandAutomation,
  deleteCommandAutomation,
  fireCommandAutomation,
  prepareCommandAutomation,
  setCommandRunHooks,
  stopCommandRuns,
} from './command-runner.js';

// Stand-in shell scripts and stand-in key values.

let dir = '';
let sent: string[] = [];
let chatId = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-command-versions-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
  setCommandSealKey(randomBytes(32));
  const chat = createEmptyThread({
    title: 'Reports',
    sourceType: 'orchestration',
    sourceRef: 'Reports',
    branchName: 'global',
    worktreePath: dir,
    repoPath: dir,
    agent: 'claude',
  });
  writeThread(chat);
  chatId = chat.id;
  setCommandRunHooks({
    findThread: (id) => findThreadByRef(id),
    send: async (_threadId, message) => void sent.push(message),
    env: async () => ({ PATH: process.env.PATH, HOME: '/nobody' }),
  });
  sent = [];
});

afterEach(() => {
  stopCommandRuns();
  releaseDesktopHost();
  setCommandRunHooks(null);
  setCommandSealKey(null);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const draft = (script: string, over: Partial<CommandDraft> = {}): CommandDraft => {
  writeFileSync(join(dir, 'check.sh'), script);
  return { command: 'sh check.sh', cwd: dir, threadId: chatId, when: { kind: 'every', every: '5m' }, ...over };
};
const create = (script: string, over: Partial<CommandDraft> = {}) =>
  commitCommandAutomation(prepareCommandAutomation(draft(script, over)));
const save = (id: string, next: CommandDraft) => commitCommandAutomation(prepareCommandAutomation(next, id), id);
const row = (id: string) => getCommandAutomation(id)!;
const restore = (id: string) => commitRestore(prepareRestore(id));

describe('running without a shell', () => {
  it('passes quoted arguments as they are', async () => {
    const automation = create('echo "$1|$2"\n', { command: `sh check.sh "two words" 'a;b $x'` });
    await fireCommandAutomation(automation.id);
    expect(sent[0]).toContain('two words|a;b $x');
  });

  it.each(['echo a | wc', 'echo $HOME', 'echo "$HOME"', 'run; run', 'echo a > f', 'ls *', '~/run', 'A=1 sh x', 'echo a\necho b', 'echo "a'])(
    'refuses %j',
    (command) => {
      expect(() => create('echo OK\n', { command })).toThrow();
    },
  );

  it('stops a command that prints without end', async () => {
    const outFile = join(dir, 'out');
    const result = await runCommandAttempt({
      command: 'yes',
      cwd: dir,
      env: { PATH: process.env.PATH },
      timeoutMs: 20_000,
      outFile,
      limitBytes: 100_000,
    });
    expect(result).toMatchObject({ status: 'overflow', ok: false, quiet: false });
    expect(result.output.length).toBeLessThanOrEqual(100_000);
  }, 30_000);
});

describe('variables and keys', () => {
  it('gives both to the command and leaves the key out of everything written', async () => {
    const automation = create('echo "$PROJECT $SERVICE_KEY"\n', {
      variables: { PROJECT: 'stand-in' },
      keys: [{ name: 'SERVICE_KEY', value: 'stand-in-secret-1' }],
    });
    await fireCommandAutomation(automation.id);
    expect(sent[0]).toContain('stand-in [key SERVICE_KEY]');
    expect(sent[0]).not.toContain('stand-in-secret-1');
    expect(listCommandReports(automation.id)[0]!.text).not.toContain('stand-in-secret-1');
    expect(readFileSync(commandAutomationsPath(), 'utf8')).not.toContain('stand-in-secret-1');
    expect(readCommandKeys(automation.id)).toEqual({ SERVICE_KEY: 'stand-in-secret-1' });
  });

  it('keeps a saved key when the value is left blank, and needs one when it is new', () => {
    const keys = [{ name: 'SERVICE_KEY', value: 'stand-in-secret-1' }];
    const automation = create('echo OK\n', { keys });
    save(automation.id, draft('echo OK\n', { keys: [{ name: 'SERVICE_KEY' }], name: 'Renamed' }));
    expect(readCommandKeys(automation.id)).toEqual({ SERVICE_KEY: 'stand-in-secret-1' });
    expect(() => create('echo OK\n', { keys: [{ name: 'SERVICE_KEY' }] })).toThrow(/Type a value/);
  });

  it('does not run when a key is gone, and forgets keys with the automation', async () => {
    const automation = create('touch ran; echo OK\n', { keys: [{ name: 'SERVICE_KEY', value: 'stand-in-secret-1' }] });
    rmSync(commandKeysPath());
    await fireCommandAutomation(automation.id);
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    expect(row(automation.id).lastError).toContain('SERVICE_KEY is not saved');

    const other = create('echo OK\n', { keys: [{ name: 'SERVICE_KEY', value: 'stand-in-secret-2' }] });
    deleteCommandAutomation(other.id);
    expect(readCommandKeys(other.id)).toEqual({});
  });

  it('reads ~ in a state file as the HOME the command is given', () => {
    const home = join(dir, 'proof-home');
    mkdirSync(home);
    const automation = create('echo OK\n', { variables: { HOME: home }, stateFiles: ['~/progress'] });
    expect(automation.stateFiles).toEqual([join(home, 'progress')]);
  });
});

describe('a prompt automation becoming a command', () => {
  const prompt = () =>
    createSchedule({ createdBy: 'ui', name: 'Report', prompt: 'Run the check', when: { kind: 'every', every: '5m' }, threadId: chatId });

  it('changes in place, and Restore goes back and forth', () => {
    const before = prompt();
    save(before.id, draft('echo OK\n', { name: 'Report' }));
    expect(listSchedules()).toEqual([]);
    expect(row(before.id)).toMatchObject({ id: before.id, command: 'sh check.sh' });
    expect(listPreviousKinds()).toEqual({ [before.id]: 'prompt' });

    restore(before.id);
    expect(listCommandAutomations()).toEqual([]);
    expect(getSchedule(before.id)).toMatchObject({ prompt: 'Run the check', threadId: chatId, pendingRun: null });
    expect(listPreviousKinds()).toEqual({ [before.id]: 'command' });

    restore(before.id);
    expect(listSchedules()).toEqual([]);
    expect(row(before.id).command).toBe('sh check.sh');
  });

  it('is not removed with its chat once it is a command', async () => {
    const before = prompt();
    save(before.id, draft('echo found\n'));
    deleteThreadRecord(chatId);
    expect(listCommandAutomations()).toHaveLength(1);
    await fireCommandAutomation(before.id);
    expect(row(before.id).runs[0]).toMatchObject({ threadId: 'needs-you' });
    expect(() => prepareRestore(before.id)).toThrow(/archived or gone/);
  });
});

describe('the previous version', () => {
  it('is the confirmed one before an edit, not before turning it off', () => {
    const automation = create('echo OK\n');
    save(automation.id, draft('echo OK\n', { command: 'sh check.sh again' }));
    save(automation.id, draft('echo OK\n', { command: 'sh check.sh again', enabled: false }));
    restore(automation.id);
    expect(row(automation.id)).toMatchObject({ command: 'sh check.sh', enabled: true });
    restore(automation.id);
    expect(row(automation.id).command).toBe('sh check.sh again');
  });

  it('cannot be restored while running', async () => {
    const automation = create('sleep 1; echo OK\n');
    save(automation.id, draft('sleep 1; echo OK\n', { name: 'Renamed' }));
    const run = fireCommandAutomation(automation.id);
    expect(() => prepareRestore(automation.id)).toThrow(/running/);
    await run;
  });
});

describe('what agents propose', () => {
  it('leaves the confirmed version running', async () => {
    const automation = create('echo "version $1"\n', { command: 'sh check.sh confirmed' });
    proposeCommandChange(automation.id, { command: 'sh check.sh proposed', enabled: false });
    proposeCommandDelete(automation.id);
    await fireCommandAutomation(automation.id);
    expect(sent[0]).toContain('version confirmed');
    expect(row(automation.id).enabled).toBe(true);
  });

  it('can ask for a run, which the app does', async () => {
    const automation = create('echo "asked"\n', { enabled: false });
    requestCommandRun(automation.id);
    claimDesktopHost();
    armCommandAutomations();
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 10_000 });
  });
});
