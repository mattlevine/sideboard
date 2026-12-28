/**
 * A turn is over when the runner process exits: `spawnAgentTurn` waits for it,
 * and until then the chat reads "running" and holds its queue. The real runner
 * and SDK here, with a stand-in `claude` that asks permission once, answers,
 * and exits when its input closes.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRpcServer } from '../agent-rpc/server.js';
import type { Thread } from '../types/thread.js';
import type { ClaudeTurnRequest } from './claude-turn-request.js';
import { claudeAdapter } from './claude.js';
import { RULES_GUARD_REASON } from './repo-permission-rules.js';
import { launchAgentProcess } from './spawn.js';
import { collectAgentTurn } from './stream-turn.js';

const FAKE_CLAUDE = `
import { createInterface } from 'node:readline';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
  }
  if (msg.type === 'user') {
    send({ type: 'control_request', request_id: 'ask-1', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-1',
      input: { command: 'cat .sideboard/settings.toml | head' },
      decision_reason: ${JSON.stringify(RULES_GUARD_REASON)},
    } });
  }
  if (msg.type === 'control_response' && msg.response.request_id === 'ask-1') {
    const text = 'Answer: ' + msg.response.response.behavior;
    send({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
    send({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's1', num_turns: 1 });
  }
});
lines.on('close', () => process.exit(0));
`;

let dir = '';
let rpc: AgentRpcServer;
const asked: unknown[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-claude-runner-'));
  writeFileSync(join(dir, 'claude.mjs'), FAKE_CLAUDE);
  rpc = new AgentRpcServer({
    handlers: {
      'permission.ask': async (params) => {
        asked.push(params);
        return { behavior: 'allow' };
      },
    },
  });
  await rpc.listen({ port: 0 });
});

afterAll(async () => {
  await rpc.close();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('claude-runner process', () => {
  it('exits after a turn that asked for permission', async () => {
    // Full autonomy still asks for the guard on the rules file.
    const req: ClaudeTurnRequest = {
      prompt: 'go',
      cwd: dir,
      permissionMode: 'bypassPermissions',
      claudePath: join(dir, 'claude.mjs'),
      mcpServers: {},
      allowedTools: [],
      agentRpc: { url: rpc.url!, authToken: rpc.metadata!.authToken },
    };
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const runner = fileURLToPath(new URL('./claude-runner.ts', import.meta.url));
    const child = launchAgentProcess(
      { file: process.execPath, args: ['--import', tsx, runner], cwd: dir, stdin: 'request' },
      { ...process.env, SIDEBOARD_THREAD_ID: 't1' },
    );
    const finish = collectAgentTurn(
      { id: 't1', agent: 'claude', sessionId: null, messages: [] } as unknown as Thread,
      child,
      (line) => claudeAdapter.parseEvent(line),
      () => undefined,
    );
    child.stdin!.end(JSON.stringify(req));

    let timer: ReturnType<typeof setTimeout> | undefined;
    const stuck = new Promise<'still running'>((resolve) => {
      timer = setTimeout(() => resolve('still running'), 15_000);
    });
    try {
      const ended = await Promise.race([child.then((r) => finish(r.exitCode ?? null)), stuck]);
      expect(asked).toMatchObject([{ threadId: 't1', toolName: 'Bash' }]);
      expect(ended).toMatchObject({ exitCode: 0, assistantText: 'Answer: allow' });
    } finally {
      clearTimeout(timer);
      child.kill('SIGKILL');
    }
  }, 30_000);
});
