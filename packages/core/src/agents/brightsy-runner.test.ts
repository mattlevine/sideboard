import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRpcServer } from '../agent-rpc/server.js';
import type { BrightsyTurnRequest } from './brightsy-loop.js';

const call = (command: string) =>
  `data: ${JSON.stringify({
    choices: [
      {
        delta: { tool_calls: [{ id: 'a', function: { name: 'Bash', arguments: JSON.stringify({ command }) } }] },
        finish_reason: 'tool_calls',
      },
    ],
  })}\n\ndata: [DONE]\n\n`;

let dir = '';
let api: Server;
let rpc: AgentRpcServer;
const asked: Array<Record<string, unknown>> = [];
const savedAppData = process.env.SIDEBOARD_APP_DATA;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-brightsy-runner-'));
  mkdirSync(join(dir, 'gone'));
  process.env.SIDEBOARD_APP_DATA = join(dir, 'appdata');
  const responses = [call('rm -rf gone'), call('echo $$ > shell.pid; sleep 30; touch late')];
  api = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(responses.shift() ?? 'data: [DONE]\n\n');
    });
  });
  await new Promise<void>((done) => api.listen(0, '127.0.0.1', done));
  rpc = new AgentRpcServer({
    handlers: {
      'permission.ask': async (params) => {
        asked.push(params as Record<string, unknown>);
        return { behavior: 'allow' };
      },
    },
  });
  await rpc.listen({ port: 0 });
});

afterAll(async () => {
  await rpc.close();
  api.close();
  if (savedAppData === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = savedAppData;
  rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((done) => setTimeout(done, 50));
}

describe.skipIf(process.platform === 'win32')('brightsy-runner process', () => {
  it('asks over Agent RPC, then stops its running command on SIGTERM', async () => {
    const req: BrightsyTurnRequest = {
      cwd: dir,
      threadId: 't1',
      endpoint: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      accountId: 'acc',
      accessToken: 'token',
      agentId: 'default',
      planMode: false,
      permissionMode: 'acceptEdits',
      history: [],
      prompt: 'go',
      instructions: '',
      mcpServers: [],
      agentRpc: { url: rpc.url!, authToken: rpc.metadata!.authToken },
    };
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const runner = fileURLToPath(new URL('./brightsy-runner.ts', import.meta.url));
    // Its own group, as spawn.ts starts a turn and Stop signals it.
    const child = spawn(process.execPath, ['--import', tsx, runner], { cwd: dir, detached: true });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    const closed = new Promise<number | null>((done) => child.on('close', done));
    child.stdin.end(JSON.stringify(req));

    const pidFile = join(dir, 'shell.pid');
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'));
    const shell = Number(readFileSync(pidFile, 'utf8'));
    expect(asked).toMatchObject([
      { threadId: 't1', toolName: 'Bash' },
      { threadId: 't1', toolName: 'Bash' },
    ]);
    expect(existsSync(join(dir, 'gone'))).toBe(false);
    expect(alive(shell)).toBe(true);

    process.kill(-child.pid!, 'SIGTERM');
    expect(await closed).toBe(130);
    await until(() => !alive(shell));
    expect(alive(shell)).toBe(false);
    expect(existsSync(join(dir, 'late'))).toBe(false);
    expect(out).toContain('"type":"tool_result"');
  }, 30_000);
});
