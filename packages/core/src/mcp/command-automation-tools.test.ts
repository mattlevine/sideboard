import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commandAutomationsPath,
  listCommandAutomations,
  saveCommandDefinition,
} from '../store/command-automations.js';
import { setCommandSealKey } from '../store/command-definition.js';
import { listCommandProposals } from '../store/command-proposals.js';
import { takeCommandRunRequests } from '../store/command-run-requests.js';
import { createSchedule, listSchedules } from '../store/schedules.js';
import { registerScheduleTools } from './schedule-tools.js';

type Tool = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

const tools = new Map<string, Tool>();
registerScheduleTools({
  tool: (name: string, _description: string, _schema: unknown, run: Tool) => tools.set(name, run),
} as unknown as McpServer);

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await tools.get(name)!(args);
  return { error: Boolean(result.isError), text: result.content[0]!.text };
};

let dir = '';
let id = '';
let before = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-command-tools-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'app-data'));
  // The person's automation, saved by the app. The tools run without its key.
  setCommandSealKey(randomBytes(32));
  id = saveCommandDefinition(
    {
      name: 'Check',
      command: 'sh check.sh',
      cwd: dir,
      stateFiles: [],
      variables: {},
      keyNames: [],
      threadId: 'chat-1',
      when: { kind: 'every', every: '5m' },
      timeoutMinutes: 10,
      enabled: true,
    },
    { envKeys: [], project: dir },
  ).id;
  setCommandSealKey(null);
  before = readFileSync(commandAutomationsPath(), 'utf8');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const proposals = () => listCommandProposals();

describe('schedule tools and command automations', () => {
  it.each([
    ['update_schedule', { enabled: false }, 'change', { enabled: false }],
    ['update_schedule', { chatId: 'chat-2' }, 'change', { threadId: 'chat-2' }],
    ['update_schedule', { command: 'sh other.sh' }, 'change', { command: 'sh other.sh' }],
    ['update_schedule', { variables: { MODE: 'x' } }, 'change', { variables: { MODE: 'x' } }],
    ['update_schedule', { every: '1h' }, 'change', { when: { kind: 'every', every: '1h' } }],
    ['delete_schedule', {}, 'delete', {}],
  ])('%s %j only proposes', async (tool, args, kind, changes) => {
    const result = await call(tool, { id, ...args });
    expect(result.error).toBe(false);
    expect(result.text).toContain('Proposed, not applied');
    expect(proposals()).toMatchObject([{ kind, targetId: id, changes }]);
    expect(readFileSync(commandAutomationsPath(), 'utf8')).toBe(before);
  });

  it('takes an id prefix, and refuses fields a command does not have', async () => {
    expect((await call('delete_schedule', { id: id.slice(0, 8) })).error).toBe(false);
    expect(proposals()[0]!.targetId).toBe(id);
    expect((await call('update_schedule', { id, prompt: 'x' })).text).toContain('has no prompt');
  });

  it('asks the app to run the confirmed version', async () => {
    const result = await call('run_schedule', { id });
    expect(result.error).toBe(false);
    expect(takeCommandRunRequests()).toEqual([id]);
    expect(readFileSync(commandAutomationsPath(), 'utf8')).toBe(before);
  });

  it('lists them read only, without the seal', async () => {
    const { text } = await call('list_schedules');
    expect(text).toContain('sh check.sh');
    expect(text).not.toContain('seal');
  });

  it('proposes changing a prompt automation into a command', async () => {
    const prompt = createSchedule({ createdBy: 'ui', prompt: 'Run the check', when: { kind: 'every', every: '5m' } });
    await call('update_schedule', { id: prompt.id, command: 'sh check.sh', cwd: dir });
    expect(proposals()).toMatchObject([{ kind: 'change', targetId: prompt.id, changes: { command: 'sh check.sh', cwd: dir } }]);
    expect(listSchedules()).toMatchObject([{ id: prompt.id, prompt: 'Run the check' }]);
    expect(listCommandAutomations()).toHaveLength(1);
  });

  it('turns command into a proposal that nothing runs', async () => {
    const result = await call('create_schedule', { command: 'sh other.sh', cwd: dir, every: '1h', chatId: 'chat-1' });
    expect(result.error).toBe(false);
    expect(proposals()).toMatchObject([{ kind: 'create', changes: { command: 'sh other.sh', cwd: dir, threadId: 'chat-1' } }]);
    expect(listSchedules()).toEqual([]);
    expect(listCommandAutomations()).toHaveLength(1);
  });

  it('keeps only the newest few proposals', async () => {
    for (let i = 0; i < 13; i += 1) await call('create_schedule', { command: `echo ${i}`, cwd: dir, every: '1h' });
    expect(proposals().map((p) => p.changes.command)).toEqual(
      Array.from({ length: 10 }, (_, i) => `echo ${i + 3}`),
    );
  });

  it('adds a later change to the pending one, so none is silently dropped', async () => {
    await call('update_schedule', { id, name: 'First', every: '1h' });
    await call('update_schedule', { id, name: 'Second' });
    await call('update_schedule', { id, enabled: false });
    expect(proposals().map((p) => p.changes)).toEqual([
      { name: 'Second', when: { kind: 'every', every: '1h' }, enabled: false },
    ]);
  });

  it('still needs a prompt for an ordinary automation', async () => {
    const result = await call('create_schedule', { every: '1h' });
    expect(result.error).toBe(true);
    expect(result.text).toContain('prompt is required');
  });
});
