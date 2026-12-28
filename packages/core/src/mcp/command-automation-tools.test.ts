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
import { listSchedules } from '../store/schedules.js';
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

describe('schedule tools and command automations', () => {
  it.each([
    ['update_schedule', { prompt: 'x' }],
    ['update_schedule', { enabled: false }],
    ['update_schedule', { chatId: 'chat-2' }],
    ['delete_schedule', {}],
    ['run_schedule', {}],
  ])('%s %j is refused and changes nothing', async (tool, args) => {
    const result = await call(tool, { id, ...args });
    expect(result.error).toBe(true);
    expect(result.text).toContain('Only the person changes or runs it');
    expect(readFileSync(commandAutomationsPath(), 'utf8')).toBe(before);
  });

  it('refuses by id prefix too', async () => {
    expect((await call('delete_schedule', { id: id.slice(0, 8) })).text).toContain('Only the person');
  });

  it('lists them read only, without the seal', async () => {
    const { text } = await call('list_schedules');
    expect(text).toContain('sh check.sh');
    expect(text).not.toContain('seal');
  });

  it('turns command into a proposal that nothing runs', async () => {
    const result = await call('create_schedule', { command: 'sh other.sh', cwd: dir, every: '1h', chatId: 'chat-1' });
    expect(result.error).toBe(false);
    expect(result.text).toContain('Proposed, not scheduled');
    expect(listCommandProposals()).toMatchObject([{ command: 'sh other.sh', cwd: dir, threadId: 'chat-1' }]);
    expect(listSchedules()).toEqual([]);
    expect(listCommandAutomations()).toHaveLength(1);
  });

  it('keeps only the newest few proposals', async () => {
    for (let i = 0; i < 8; i += 1) await call('create_schedule', { command: `echo ${i}`, cwd: dir, every: '1h' });
    expect(listCommandProposals().map((p) => p.command)).toEqual(['echo 3', 'echo 4', 'echo 5', 'echo 6', 'echo 7']);
  });

  it('still needs a prompt for an ordinary automation', async () => {
    const result = await call('create_schedule', { every: '1h' });
    expect(result.error).toBe(true);
    expect(result.text).toContain('prompt is required');
  });
});
