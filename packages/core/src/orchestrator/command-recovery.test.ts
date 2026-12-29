import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateAppEnvironment, updateIntegrationsSettings } from '../store/app-settings.js';
import {
  commandAutomationsPath,
  getCommandAutomation,
  listCommandAutomations,
} from '../store/command-automations.js';
import {
  setCommandSealKey,
  setCommandSealProblem,
  type CommandDraft,
} from '../store/command-definition.js';
import { commandKeysPath, readCommandKeys } from '../store/command-keys.js';
import { commandReportsChangedPath, listCommandReports, waitingCommandReports } from '../store/command-reports.js';
import { listPreviousKinds, savePreviousVersion } from '../store/command-versions.js';
import { claimDesktopHost, releaseDesktopHost } from '../store/desktop-host.js';
import { promptAutomation, putPromptAutomation } from '../store/schedule-command.js';
import { createSchedule, listSchedules } from '../store/schedules.js';
import { createEmptyThread, findThreadByRef, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { COMMAND_DROPPED_REASON } from './command-dropped.js';
import { openAttempt } from './command-outbox.js';
import { dropDuplicateAutomations } from './command-restore.js';
import {
  armCommandAutomations,
  commandBlocked,
  commitCommandAutomation,
  deleteCommandAutomation,
  fireCommandAutomation,
  prepareCommandAutomation,
  setCommandRunHooks,
  stopCommandRuns,
} from './command-runner.js';
import { Orchestrator } from './orchestrator.js';

// Stand-in shell scripts and stand-in key values.

let dir = '';
let sent: string[] = [];
let chatId = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-command-recovery-'));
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
    // The chat is busy: the message waits in its queue.
    send: async (threadId, message) => {
      sent.push(message);
      updateThread(threadId, { queue: [...(readThread(threadId)?.queue ?? []), message] });
    },
    env: async () => ({ PATH: process.env.PATH }),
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
const row = (id: string) => getCommandAutomation(id)!;

describe('a key that cannot be read', () => {
  const PROBLEM = 'The key cannot be read.';

  it('blocks every row with the reason, and Run now says it', async () => {
    const { id } = create('touch ran; echo OK\n');
    setCommandSealProblem(PROBLEM);
    expect(commandBlocked(row(id))).toBe(PROBLEM);
    await expect(fireCommandAutomation(id)).rejects.toThrow(PROBLEM);
    expect(() => create('echo OK\n')).toThrow(PROBLEM);
    claimDesktopHost();
    armCommandAutomations();
    expect(existsSync(join(dir, 'ran'))).toBe(false);
  });

  it('still brings a cut-off run to the person', async () => {
    const { id } = create('echo OK\n');
    const file = openAttempt(id, Date.now(), 1);
    writeFileSync(file.file, 'found something\n');
    setCommandSealProblem(PROBLEM);
    claimDesktopHost();
    armCommandAutomations();
    await vi.waitFor(() => expect(waitingCommandReports(id).count).toBe(1));
    expect(waitingCommandReports(id).latest).toMatchObject({ reason: PROBLEM });
    expect(waitingCommandReports(id).latest!.text).toContain('found something');
    expect(sent).toEqual([]);
  });

  it('can still be deleted', () => {
    const { id } = create('echo OK\n');
    setCommandSealProblem(PROBLEM);
    deleteCommandAutomation(id);
    expect(listCommandAutomations()).toEqual([]);
  });
});

it('lists a row whose schedule cannot be read, as not running', () => {
  const { id } = create('echo OK\n');
  const raw = JSON.parse(readFileSync(commandAutomationsPath(), 'utf8')) as Array<Record<string, unknown>>;
  raw[0]!.when = { kind: 'sometimes' };
  writeFileSync(commandAutomationsPath(), JSON.stringify(raw));
  expect(listCommandAutomations().map((entry) => entry.id)).toEqual([id]);
  expect(commandBlocked(row(id))).toMatch(/Changed outside Sideboard/);
});

describe('one id as both a prompt and a command after a crash', () => {
  const prompt = () =>
    createSchedule({ name: 'Check', prompt: 'Run the check', when: { kind: 'every', every: '5m' }, threadId: chatId });

  it('keeps the command saved after the prompt, and the prompt to restore', () => {
    const old = prompt();
    const { id } = create('echo OK\n');
    // As a crash leaves it: the command saved, the prompt not yet removed.
    putPromptAutomation({ ...old, id, updatedAt: '2000-01-01T00:00:00.000Z' });
    dropDuplicateAutomations();
    expect(listCommandAutomations().map((entry) => entry.id)).toEqual([id]);
    expect(promptAutomation(id)).toBeNull();
    expect(listPreviousKinds()[id]).toBe('prompt');
  });

  it('keeps the prompt restored after the command, and the command to restore', () => {
    const old = prompt();
    const { id } = create('echo OK\n');
    savePreviousVersion(id, { kind: 'prompt', schedule: { ...old, id } });
    putPromptAutomation({ ...old, id, updatedAt: new Date(Date.now() + 1000).toISOString() });
    dropDuplicateAutomations();
    expect(listCommandAutomations()).toEqual([]);
    expect(listSchedules().map((entry) => entry.id)).toContain(id);
    expect(listPreviousKinds()[id]).toBe('command');
  });

  it('has the keys saved before the automation is', () => {
    writeFileSync(commandAutomationsPath(), 'not json');
    const keys = [{ name: 'SERVICE_KEY', value: 'stand-in-value' }];
    // The row cannot be written, as if the app had stopped there.
    expect(() => create('echo OK\n', { keys })).toThrow();
    expect(existsSync(commandKeysPath())).toBe(true);
    rmSync(commandAutomationsPath());
    const { id } = create('echo OK\n', { keys });
    expect(readCommandKeys(id)).toEqual({ SERVICE_KEY: 'stand-in-value' });
  });
});

describe('a queued message the chat drops', () => {
  it('goes to Needs you when the chat is force-stopped', async () => {
    const { id } = create('echo "new item"\n');
    await fireCommandAutomation(id);
    expect(waitingCommandReports(id).count).toBe(0);
    new Orchestrator().stop(chatId, { notifyParent: false });
    expect(readThread(chatId)!.queue).toEqual([]);
    expect(waitingCommandReports(id)).toMatchObject({ count: 1, latest: { reason: COMMAND_DROPPED_REASON } });
    expect(waitingCommandReports(id).latest!.text).toContain('new item');
    expect(listCommandReports(id)).toHaveLength(1);
    expect(existsSync(commandReportsChangedPath())).toBe(true);
  });

  it('goes to Needs you when the chat is archived', async () => {
    const { id } = create('echo "new item"\n');
    await fireCommandAutomation(id);
    await new Orchestrator().archive(chatId);
    expect(waitingCommandReports(id).count).toBe(1);
  });

  it('keeps one edited in the queue', async () => {
    const { id } = create('echo "new item"\n');
    await fireCommandAutomation(id);
    updateThread(chatId, { queue: [`${sent[0]}\nnoted`] });
    new Orchestrator().stop(chatId, { notifyParent: false });
    expect(waitingCommandReports(id).latest!.text).toContain('noted');
  });

  it('stays queued, and sent, after a Stop that keeps the queue', async () => {
    const { id } = create('echo "new item"\n');
    await fireCommandAutomation(id);
    new Orchestrator().stop(chatId, { clearQueue: false, notifyParent: false });
    expect(readThread(chatId)!.queue).toEqual(sent);
    expect(waitingCommandReports(id).count).toBe(0);
  });
});

it('keeps connected tokens and saved environment keys out of output', async () => {
  updateAppEnvironment({ SERVICE_KEY: 'saved-stand-in-value' });
  updateIntegrationsSettings({ vercelToken: 'vercel-stand-in-value', supabaseAccessToken: 'supabase-stand-in-value' });
  const { id } = create('echo "saved-stand-in-value vercel-stand-in-value supabase-stand-in-value"\n');
  await fireCommandAutomation(id);
  expect(sent[0]).toContain('[key SERVICE_KEY] [key VERCEL_TOKEN] [key SUPABASE_ACCESS_TOKEN]');
  expect(sent[0]).not.toContain('stand-in-value');
  expect(listCommandReports(id)[0]!.text).not.toContain('stand-in-value');
});
