import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMMAND_NEEDS_YOU, getCommandAutomation, listCommandAutomations } from '../store/command-automations.js';
import { checkStateFiles, setCommandSealKey, type CommandDraft } from '../store/command-definition.js';
import {
  COMMAND_REPORT_LIMIT,
  commandReportsDir,
  dismissCommandReports,
  listCommandReports,
  saveCommandReport,
  waitingCommandReports,
} from '../store/command-reports.js';
import { claimDesktopHost, releaseDesktopHost } from '../store/desktop-host.js';
import { appDataDir } from '../store/paths.js';
import {
  createEmptyThread,
  deleteThreadRecord,
  findThreadByRef,
  updateThread,
  writeThread,
} from '../store/thread-store.js';
import { runCommandAttempt } from './command-exec.js';
import { readOutbox } from './command-outbox.js';
import {
  armCommandAutomations,
  commandBlocked,
  commandChatGone,
  commitCommandAutomation,
  deleteCommandAutomation,
  fireCommandAutomation,
  isCommandRunning,
  onCommandRunsChanged,
  prepareCommandAutomation,
  setCommandRunHooks,
  stopCommandRuns,
} from './command-runner.js';
import { beforeCloudRun, dropReportedState, holdsState, setCloudStateHooks } from './command-state.js';

// Stand-in scripts that record their progress in a file.

let dir = '';
let chatId = '';
let progress = '';
let sent: string[] = [];
let sendFails = false;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-command-state-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
  progress = join(dir, 'progress');
  setCommandSealKey(randomBytes(32));
  setCommandRunHooks({
    findThread: (id) => findThreadByRef(id),
    send: async (_threadId, message) => {
      if (sendFails) throw new Error('store is busy');
      sent.push(message);
    },
    env: async () => ({ PATH: process.env.PATH }),
    attempt: (opts) => runCommandAttempt({ ...opts, killGraceMs: 200 }),
  });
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
  sent = [];
  sendFails = false;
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
      threadId: chatId,
      stateFiles: ['progress'],
      when: { kind: 'every', every: '5m' },
      ...over,
    }),
  );
}

/** Says what is new once, and remembers it in `progress`. `after` runs between the two. */
const findsOnce = (after = 'true') =>
  `if grep -q item progress 2>/dev/null; then echo OK; else echo item > progress; ${after}; echo "new item"; fi\n`;

const row = (id: string) => getCommandAutomation(id)!;
const state = () => (existsSync(progress) ? readFileSync(progress, 'utf8') : null);

describe('state files', () => {
  it('puts them back before the retry, so a crash after saving does not hide the finding', async () => {
    // First attempt saves what it saw, then dies before saying anything.
    const automation = create(findsOnce('if [ ! -f tried ]; then touch tried; exit 1; fi'));
    await fireCommandAutomation(automation.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('new item');
    expect(state()).toBe('item\n');
    expect(holdsState(automation.id)).toBe(false);
  });

  it('puts them back, with their time, when both attempts fail', async () => {
    writeFileSync(progress, 'before\n');
    const then = new Date('2026-01-02T03:04:05Z');
    utimesSync(progress, then, then);
    const automation = create('echo after > progress; echo partial; exit 3\n');
    await fireCommandAutomation(automation.id);
    expect(state()).toBe('before\n');
    expect(statSync(progress).mtime.toISOString()).toBe(then.toISOString());
    expect(sent[0]).toContain('partial');
    expect(holdsState(automation.id)).toBe(false);
  });

  it('removes a state file that did not exist before a failed run', async () => {
    const automation = create('echo item > progress; exit 1\n');
    await fireCommandAutomation(automation.id);
    expect(state()).toBeNull();
  });

  it('keeps the new state once a good run’s output is in the chat', async () => {
    const automation = create(findsOnce());
    await fireCommandAutomation(automation.id);
    await fireCommandAutomation(automation.id);
    expect(sent).toHaveLength(1);
    expect(state()).toBe('item\n');
    expect(holdsState(automation.id)).toBe(false);
  });

  it('puts them back at launch after a quit that cut off the run', async () => {
    writeFileSync(progress, 'old\n');
    const automation = create('echo item > progress; touch wrote; sleep 30\n');
    const cut = fireCommandAutomation(automation.id);
    await vi.waitFor(() => expect(existsSync(join(dir, 'wrote'))).toBe(true));
    stopCommandRuns();
    await cut;
    expect(state()).toBe('item\n');
    expect(holdsState(automation.id)).toBe(true);

    claimDesktopHost();
    armCommandAutomations();
    await vi.waitFor(() => expect(row(automation.id).runs).toHaveLength(1));
    expect(state()).toBe('old\n');
    expect(sent[0]).toContain('state files were put back');
    expect(holdsState(automation.id)).toBe(false);
  }, 20_000);

  it('puts them back and keeps the output when the send fails, then sends it', async () => {
    const automation = create(findsOnce());
    sendFails = true;
    await fireCommandAutomation(automation.id);
    expect(state()).toBeNull();
    expect(row(automation.id).runs[0]!.error).toContain('waiting to be sent');

    // Next launch, with the chat taking it again.
    stopCommandRuns();
    sendFails = false;
    claimDesktopHost();
    armCommandAutomations();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toContain('new item');
    await vi.waitFor(() => expect(holdsState(automation.id)).toBe(false));
    expect(readOutbox(automation.id)).toEqual([]);
    // The state is still as before the run that could not report, so the next run looks again.
    expect(state()).toBeNull();
  });

  it('puts them back when neither the chat nor Needs you can take the output', async () => {
    const automation = create(findsOnce());
    updateThread(chatId, { status: 'archived' });
    // A file where the report folder should be.
    mkdirSync(join(appDataDir(), 'command-reports'), { recursive: true });
    writeFileSync(commandReportsDir(automation.id), '');
    await fireCommandAutomation(automation.id);
    expect(state()).toBeNull();
    expect(row(automation.id).runs[0]!.error).toContain('could not be saved');
    expect(readOutbox(automation.id)).not.toEqual([]);
  });

  it('does not run when a state file cannot be copied', async () => {
    const automation = create('touch ran; echo OK\n');
    symlinkSync(join(dir, 'check.sh'), progress);
    await fireCommandAutomation(automation.id);
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    expect(row(automation.id).runs[0]!.error).toContain('Not a plain file');
  });

  it('puts them back when the automation is deleted mid-run', async () => {
    writeFileSync(progress, 'old\n');
    const automation = create('echo item > progress; touch wrote; sleep 30\n');
    const run = fireCommandAutomation(automation.id).catch(() => null);
    await vi.waitFor(() => expect(existsSync(join(dir, 'wrote'))).toBe(true));
    deleteCommandAutomation(automation.id);
    await run;
    expect(state()).toBe('old\n');
    expect(holdsState(automation.id)).toBe(false);
  }, 20_000);

  it('takes only plain files outside Sideboard’s own data', () => {
    mkdirSync(join(dir, 'folder'));
    symlinkSync(join(dir, 'check.sh'), join(dir, 'link'));
    expect(checkStateFiles(['progress', ' progress ', ''], dir)).toEqual([progress]);
    expect(() => checkStateFiles(['folder'], dir)).toThrow(/plain file/);
    expect(() => checkStateFiles(['link'], dir)).toThrow(/plain file/);
    expect(() => checkStateFiles(['missing/progress'], dir)).toThrow(/No such folder/);
    expect(() => checkStateFiles([join(appDataDir(), 'command-automations.json')], dir)).toThrow(/data folder/);
  });
});

describe('a chat that is gone', () => {
  it.each([
    ['archived', () => updateThread(chatId, { status: 'archived' })],
    ['deleted', () => deleteThreadRecord(chatId)],
  ])('keeps the automation running when its chat is %s, with the output in Needs you', async (_how, gone) => {
    const automation = create(findsOnce());
    gone();
    expect(listCommandAutomations()).toHaveLength(1);
    expect(commandChatGone(row(automation.id))).toBe(true);
    expect(commandBlocked(row(automation.id))).toBeNull();

    await fireCommandAutomation(automation.id);
    expect(sent).toEqual([]);
    expect(row(automation.id).runs[0]).toMatchObject({ threadId: COMMAND_NEEDS_YOU });
    expect(row(automation.id).runs[0]!.error).toBeUndefined();
    const waiting = waitingCommandReports(automation.id);
    expect(waiting.count).toBe(1);
    expect(waiting.latest).toMatchObject({ sentTo: null, reason: expect.stringContaining('archived or gone') });
    expect(waiting.latest!.text).toContain('new item');
    // Needs you has it, so the new state stands.
    expect(state()).toBe('item\n');

    dismissCommandReports(automation.id);
    expect(waitingCommandReports(automation.id).count).toBe(0);
    expect(listCommandReports(automation.id)).toHaveLength(1);
  });
});

describe('telling the window', () => {
  it('says so once a run has ended and been recorded', async () => {
    const automation = create(findsOnce());
    const ends: Array<{ running: boolean; runs: number }> = [];
    onCommandRunsChanged(() => ends.push({ running: isCommandRunning(automation.id), runs: row(automation.id).runs.length }));
    await fireCommandAutomation(automation.id);
    onCommandRunsChanged(() => {});
    expect(ends).toEqual([{ running: false, runs: 1 }]);
  });
});

describe('kept output', () => {
  it('outlives more quiet runs than the history holds', async () => {
    const automation = create(findsOnce());
    for (let i = 0; i < 12; i += 1) await fireCommandAutomation(automation.id);
    expect(row(automation.id).runs.every((run) => run.threadId == null)).toBe(true);
    const reports = listCommandReports(automation.id);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ sentTo: chatId });
    expect(reports[0]!.text).toContain('new item');
  }, 20_000);

  it('drops the oldest delivered output past the limit, never one still waiting', () => {
    const report = (text: string, sentTo: string | null) =>
      saveCommandReport('a1', { at: new Date().toISOString(), sentTo, reason: null, text }, 1000);
    report('unseen', null);
    for (let i = 0; i < COMMAND_REPORT_LIMIT + 3; i += 1) report(`delivered ${i}`, 'chat');
    const texts = listCommandReports('a1').map((entry) => entry.text);
    expect(texts).toHaveLength(COMMAND_REPORT_LIMIT + 1);
    expect(texts[0]).toBe(`delivered ${COMMAND_REPORT_LIMIT + 2}`);
    expect(texts).toContain('unseen');
    expect(texts).not.toContain('delivered 0');
  });
});

describe('the cloud’s part of a command run', () => {
  afterEach(() => setCloudStateHooks(null));

  it('stops and fails no run when it throws', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    setCloudStateHooks({
      beforeRun: () => {
        throw new Error('cannot read');
      },
      counted: () => {
        throw new Error('cannot write');
      },
    });
    await expect(beforeCloudRun('auto-1')).resolves.toBeUndefined();
    expect(() => dropReportedState('auto-1', true)).not.toThrow();
    expect(said).toHaveBeenCalledTimes(2);
    said.mockRestore();
  });
});
