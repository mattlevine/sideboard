#!/usr/bin/env node
/**
 * The process of one Brightsy turn. Reads a BrightsyTurnRequest JSON blob from
 * stdin, runs the tool loop (brightsy-loop.ts), and prints NDJSON on stdout.
 * Stop sends SIGTERM to this process group: the running shell command (in a
 * group of its own) is killed by the abort, MCP servers by the signal.
 *
 * Exit codes: 0 finished, 1 failed, 130 stopped.
 */
import { createInterface } from 'node:readline';
import { AgentRpcClient } from '../agent-rpc/client.js';
import { dropNestedElectronEnvFromProcess } from '../hook/nested-electron-env.js';
import { brightsyAccessToken } from '../brightsy/turn-auth.js';
import { runBrightsyTurn, type BrightsyTurnRequest } from './brightsy-loop.js';

dropNestedElectronEnvFromProcess();

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function readStdin(): Promise<string> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const chunks: string[] = [];
  for await (const line of rl) chunks.push(line);
  return chunks.join('\n').trim();
}

async function main(): Promise<number> {
  const raw = await readStdin();
  if (!raw) {
    process.stderr.write('brightsy-runner: empty stdin\n');
    return 1;
  }
  const req = JSON.parse(raw) as BrightsyTurnRequest;
  if (!req.prompt || !req.cwd || !req.accessToken || !req.accountId) {
    process.stderr.write('brightsy-runner: prompt, cwd, accountId, and accessToken are required\n');
    return 1;
  }
  const abort = new AbortController();
  const onStop = () => {
    abort.abort();
    setTimeout(() => process.exit(130), 3_000).unref();
  };
  process.once('SIGTERM', onStop);
  process.once('SIGINT', onStop);

  const rpc = req.agentRpc ? new AgentRpcClient(req.agentRpc) : null;
  try {
    return await runBrightsyTurn(req, emit, {
      signal: abort.signal,
      ...(rpc ? { permissionCall: (method, params) => rpc.call(method, params) } : {}),
      refreshToken: () => brightsyAccessToken(req.accountId).then((a) => a.accessToken, () => null),
    });
  } finally {
    rpc?.close();
  }
}

main()
  .catch((err) => {
    emit({ type: 'error', error: err instanceof Error ? err.message : String(err) });
    return 1;
  })
  // Exit once stdout is flushed; a lingering socket must not hold the turn open.
  .then((code) => process.stdout.write('', () => process.exit(code)));
