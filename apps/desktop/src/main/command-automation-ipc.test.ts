import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commandAutomationsPath,
  createEmptyThread,
  createSchedule,
  listCommandAutomations,
  listSchedules,
  proposeCommandChange,
  writeThread,
} from '@sideboard-ai/core';
import { COMPUTER_USE_REFUSAL, registerCommandAutomationIpc } from './command-automation-ipc';
import { initCommandSealKey } from './command-automation-key';
import { postEvent } from './computer-use-bridge';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
type Asked = { detail: string; message: string; defaultId: number; cancelId: number; buttons: string[] };

const electron = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  showMessageBox: vi.fn(),
  encryption: true,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: Handler) => electron.handlers.set(name, handler) },
  dialog: { showMessageBox: electron.showMessageBox },
  safeStorage: {
    isEncryptionAvailable: () => electron.encryption,
    encryptString: (text: string) => Buffer.from(`enc:${[...text].reverse().join('')}`),
    decryptString: (data: Buffer) => {
      if (!data.toString().startsWith('enc:')) throw new Error('Error while decrypting');
      return [...data.toString().slice(4)].reverse().join('');
    },
  },
  BrowserWindow: class {},
  desktopCapturer: {},
  screen: {},
  shell: {},
  systemPreferences: { isTrustedAccessibilityClient: () => true },
}));
vi.mock('./cg-events', () => ({ postComputerUseEvent: vi.fn() }));

/** Set to have the next run refused before it starts, as one held for the cloud is. */
const held = vi.hoisted(() => ({ why: null as Error | null }));
vi.mock('@sideboard-ai/core', async (original) => {
  const core = await original<typeof import('@sideboard-ai/core')>();
  const fire: typeof core.fireCommandAutomation = (id, opts) => (held.why ? Promise.reject(held.why) : core.fireCommandAutomation(id, opts));
  return { ...core, fireCommandAutomation: fire };
});

const call = (name: string, ...args: unknown[]) => electron.handlers.get(name)!({}, ...args) as Promise<unknown>;
const answer = (response: number) => electron.showMessageBox.mockResolvedValueOnce({ response });
const asked = () => electron.showMessageBox.mock.calls.at(-1)![0] as Asked;

let dir = '';
let chatId = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-command-ipc-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
  electron.encryption = true;
  electron.showMessageBox.mockReset();
  registerCommandAutomationIpc(() => null, () => {});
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
  initCommandSealKey();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const draft = () => ({
  command: 'sh check.sh',
  cwd: dir,
  threadId: chatId,
  when: { kind: 'every', every: '5m' },
});

const save = async () => {
  answer(1);
  await call('saveCommandAutomation', draft());
  return listCommandAutomations()[0]!;
};

describe('confirming a command automation', () => {
  it('writes nothing until the person presses the action, with Cancel as the default', async () => {
    answer(0);
    expect(await call('saveCommandAutomation', draft())).toEqual({ saved: false });
    expect(existsSync(commandAutomationsPath())).toBe(false);
    expect(asked()).toMatchObject({ defaultId: 0, cancelId: 0, buttons: ['Cancel', 'Save'] });
    expect(asked().detail).toContain('sh check.sh');
    expect(asked().detail).toContain(`Folder: ${dir}`);
    expect(asked().detail).toContain(`Output goes to: Reports (chat ${chatId.slice(0, 8)})`);
    expect(asked().detail).toContain('every 5m');

    const row = await save();
    expect(row).toMatchObject({ command: 'sh check.sh', cwd: dir, threadId: chatId, enabled: true });
  });

  it('names the state files it will rewrite, and seals them', async () => {
    answer(1);
    await call('saveCommandAutomation', { ...draft(), stateFiles: ['progress.json'] });
    expect(asked().detail).toContain(`State files, rewritten to undo a run that did not finish: ${join(dir, 'progress.json')}`);
    expect(listCommandAutomations()[0]!.stateFiles).toEqual([join(dir, 'progress.json')]);
  });

  it('asks before turning off and before deleting', async () => {
    const { id } = await save();
    answer(0);
    await call('setCommandAutomationEnabled', id, false);
    answer(0);
    await call('deleteCommandAutomation', id);
    expect(listCommandAutomations()).toMatchObject([{ id, enabled: true }]);
    answer(1);
    await call('deleteCommandAutomation', id);
    expect(listCommandAutomations()).toEqual([]);
  });

  it('refuses computer use while the dialog is open', async () => {
    let during: unknown;
    electron.showMessageBox.mockImplementationOnce(async () => {
      try {
        postEvent({ type: 'click', x: 1, y: 1 });
      } catch (err) {
        during = err;
      }
      return { response: 0 };
    });
    await call('saveCommandAutomation', draft());
    expect(String(during)).toContain('Computer use cannot answer it');
    // Released once the person has answered.
    expect(() => postEvent({ type: 'click', x: 1, y: 1 })).not.toThrow();
  });

  it('refuses a change computer use just clicked for', async () => {
    postEvent({ type: 'click', x: 1, y: 1 });
    await expect(call('saveCommandAutomation', draft())).rejects.toThrow(COMPUTER_USE_REFUSAL);
    expect(electron.showMessageBox).not.toHaveBeenCalled();
    expect(existsSync(commandAutomationsPath())).toBe(false);
  });
});

describe('variables, keys and earlier versions', () => {
  // Past the computer-use click of the tests above.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 30_000 });
  });

  it('names variables and keys in the dialog, never a key value', async () => {
    answer(1);
    await call('saveCommandAutomation', {
      ...draft(),
      variables: { PROJECT: 'stand-in' },
      keys: [{ name: 'SERVICE_KEY', value: 'stand-in-secret-1' }],
    });
    expect(asked().detail).toContain('Variables: PROJECT=stand-in');
    expect(asked().detail).toContain('Keys for this command only: SERVICE_KEY (new value)');
    expect(asked().detail).not.toContain('stand-in-secret-1');
    const views = await call('listCommandAutomations');
    expect(JSON.stringify(views)).not.toContain('stand-in-secret-1');
  });

  it('lists what a proposal would change, and what saving it changes', async () => {
    const { id } = await save();
    proposeCommandChange(id, { command: 'sh other.sh' });
    const [proposal] = (await call('listCommandProposals')) as Array<{ lines: string[]; targetName: string }>;
    expect(proposal).toMatchObject({ targetName: 'sh check.sh', lines: ['Command: sh check.sh → sh other.sh'] });
    answer(0);
    await call('saveCommandAutomation', { ...draft(), command: 'sh other.sh', name: 'sh check.sh' }, id);
    expect(asked().detail).toContain('• Command: sh check.sh → sh other.sh');
    expect(listCommandAutomations()[0]!.command).toBe('sh check.sh');
  });

  it('turns a prompt automation into a command and restores the prompt, asking both times', async () => {
    const prompt = createSchedule({ createdBy: 'ui', prompt: 'Run the check', when: { kind: 'every', every: '5m' }, threadId: chatId });
    answer(1);
    await call('saveCommandAutomation', draft(), prompt.id);
    expect(asked().detail).toContain('A prompt automation becomes a command');
    // A field the prompt never had is not a change from "none".
    expect(asked().detail).not.toContain('none →');
    expect(listSchedules()).toEqual([]);
    expect(await call('listRestorableAutomations')).toEqual({ [prompt.id]: 'prompt' });

    answer(0);
    expect(await call('restoreAutomation', prompt.id)).toEqual({ saved: false });
    expect(listCommandAutomations()).toHaveLength(1);
    answer(1);
    await call('restoreAutomation', prompt.id);
    expect(asked().detail).toContain('Run the check');
    expect(listCommandAutomations()).toEqual([]);
    expect(listSchedules()).toMatchObject([{ id: prompt.id, prompt: 'Run the check' }]);
  });
});

describe('the seal key', () => {
  it('is kept encrypted and read back', async () => {
    // Past the previous test's computer-use click.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
    const path = join(dir, 'app-data', 'command-seal.key');
    const stored = readFileSync(path, 'utf8');
    expect(stored).toMatch(/^enc:[0-9a-f]{64}$/);
    await save();
    expect(initCommandSealKey()).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(stored);
    const [row] = (await call('listCommandAutomations')) as Array<{ blocked: string | null }>;
    expect(row!.blocked).toBeNull();
    expect(row).not.toHaveProperty('seal');
  });

  it('saves nothing when this Mac cannot keep it', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
    electron.encryption = false;
    expect(initCommandSealKey()).toBe(false);
    answer(1);
    await expect(call('saveCommandAutomation', draft())).rejects.toThrow('Keychain');
    expect(existsSync(commandAutomationsPath())).toBe(false);
  });
});

describe('Run now', () => {
  beforeEach(() => {
    // Past the previous test's computer-use click.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 360_000 });
  });
  afterEach(() => {
    held.why = null;
  });

  it('answers with why when the run did not start', async () => {
    const { id } = await save();
    held.why = new Error('Not run. This Mac cannot reach your cloud.');
    await expect(call('runCommandAutomation', id)).rejects.toThrow('This Mac cannot reach your cloud');
  });
});

describe('a seal key that cannot be decrypted', () => {
  const path = () => join(dir, 'app-data', 'command-seal.key');
  const spoil = () => {
    writeFileSync(path(), 'from another Mac');
    expect(initCommandSealKey()).toBe(false);
  };
  const blocked = async () =>
    ((await call('listCommandAutomations')) as Array<{ blocked: string | null }>).map((row) => row.blocked);

  beforeEach(() => {
    // Past the previous test's computer-use click.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 180_000 });
  });

  it('shows on the row and refuses Run now and on/off with the reason', async () => {
    const { id } = await save();
    spoil();
    expect(await blocked()).toEqual([expect.stringContaining('cannot read the key')]);
    await expect(async () => call('runCommandAutomation', id)).rejects.toThrow('cannot read the key');
    await expect(call('setCommandAutomationEnabled', id, false)).rejects.toThrow('cannot read the key');
  });

  it('is replaced by a save the person confirms, and the old file is kept', async () => {
    const { id } = await save();
    spoil();
    answer(0);
    await call('saveCommandAutomation', draft(), id);
    expect(readFileSync(path(), 'utf8')).toBe('from another Mac');
    expect(asked().detail).toContain('saving makes a new one');
    answer(1);
    expect(await call('saveCommandAutomation', draft(), id)).toEqual({ saved: true });
    expect(await blocked()).toEqual([null]);
    const kept = readdirSync(join(dir, 'app-data')).filter((name) => name.startsWith('command-seal.key.unreadable-'));
    expect(kept.map((name) => readFileSync(join(dir, 'app-data', name), 'utf8'))).toEqual(['from another Mac']);
  });

  it('is never replaced while the Keychain is refused', async () => {
    const { id } = await save();
    const stored = readFileSync(path(), 'utf8');
    electron.encryption = false;
    expect(initCommandSealKey()).toBe(false);
    expect(await blocked()).toEqual([expect.stringContaining('Always Allow')]);
    await expect(call('saveCommandAutomation', draft(), id)).rejects.toThrow('Always Allow');
    expect(readFileSync(path(), 'utf8')).toBe(stored);
    electron.encryption = true;
    answer(1);
    await call('saveCommandAutomation', draft(), id);
    expect(readFileSync(path(), 'utf8')).toBe(stored);
  });

  it('still deletes', async () => {
    const { id } = await save();
    spoil();
    answer(1);
    await call('deleteCommandAutomation', id);
    expect(listCommandAutomations()).toEqual([]);
  });
});

it('shows everything sealed when turning off and deleting', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 240_000 });
  const { id } = await save();
  for (const [name, args] of [['setCommandAutomationEnabled', [id, false]], ['deleteCommandAutomation', [id]]] as const) {
    answer(0);
    await call(name, ...args);
    expect(asked().detail).toContain(`Folder: ${dir}`);
    expect(asked().detail).toContain(`Output goes to: Reports (chat ${chatId.slice(0, 8)})`);
  }
});

