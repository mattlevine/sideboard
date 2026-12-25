/** What a Brightsy turn is launched with (the adapter is brightsy.ts). */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentRpcConnectFromMetadata } from '../agent-rpc/metadata.js';
import { brightsyAccessToken } from '../brightsy/turn-auth.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { appDataDir } from '../store/paths.js';
import type { Thread } from '../types/thread.js';
import { brightsyHistory } from './brightsy-history.js';
import type { BrightsyTurnRequest } from './brightsy-loop.js';
import { readBrightsyUserMcpServers, type BrightsyMcpServerSpec } from './brightsy-mcp.js';
import { decodeBrightsyTarget } from './brightsy-targets.js';
import { buildInjectedMcpServers, shouldInjectBrightsyMcp } from './injected-mcp.js';
import { applyNodeLaunch, resolveNodeLaunch } from './node-launch.js';
import { packagedCursorRuntimeDir } from './packaged-runtime.js';
import { registeredMcpLaunchForThread } from './registered-mcp.js';
import { normalizeTurnInput, type AgentTurnInput } from './turn-input.js';
import { permissionMode, type TurnCommand } from './types.js';
import { isolatedBrightsyTurn } from './isolated-runner-turn.js';

function entryDir(): string {
  const cjsDir = typeof __dirname !== 'undefined' ? __dirname : '';
  if (cjsDir) return cjsDir;
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    try {
      const req = createRequire(process.cwd() + '/');
      return dirname(req.resolve('@sideboard-ai/core'));
    } catch {
      return process.cwd();
    }
  }
}

/** Resolve the compiled turn runner (tsup emits dist/agents/brightsy-runner.*). */
export function brightsyRunnerPath(): string {
  const packagedRoot = packagedCursorRuntimeDir();
  if (packagedRoot) {
    const packaged = join(packagedRoot, 'core-dist', 'agents', 'brightsy-runner.js');
    if (existsSync(packaged)) return packaged;
  }
  const root = entryDir();
  const candidates = [
    join(root, 'agents', 'brightsy-runner.js'),
    join(root, 'agents', 'brightsy-runner.cjs'),
    join(root, 'dist', 'agents', 'brightsy-runner.js'),
    join(root, 'dist', 'agents', 'brightsy-runner.cjs'),
    join(root, 'brightsy-runner.ts'),
    join(root, 'src', 'agents', 'brightsy-runner.ts'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

/**
 * The MCP servers of a turn, the same set the other agents get: Sideboard's
 * (and Brightsy's, when asked for), the ones registered for this project, and
 * the person's own `~/.brightsy/mcp.json`. Earlier entries win a name.
 */
async function brightsyTurnMcpServers(
  thread: Thread,
): Promise<{ servers: BrightsyMcpServerSpec[]; end: () => void }> {
  const orchestrator = isOrchestratorThread(thread);
  const injected = await buildInjectedMcpServers({
    includeSideboard: true,
    includeBrightsy: shouldInjectBrightsyMcp(thread, { orchestrator }),
    orchestratorThreadId: orchestrator ? thread.id : null,
    threadId: thread.id,
  });
  const registered = await registeredMcpLaunchForThread(thread);
  const all: BrightsyMcpServerSpec[] = [
    ...injected.map((s) => ({
      ...s,
      source: s.name === 'sideboard' ? ('sideboard' as const) : ('brightsy' as const),
    })),
    ...registered.servers.map((s) => ({
      name: s.name,
      source: 'registered' as const,
      ...(s.transport === 'http'
        ? { url: s.url, headers: s.headers }
        : { command: s.command, args: s.args, env: s.env }),
    })),
    // A coordinator stays on the injected servers, like the other agents.
    ...(orchestrator ? [] : readBrightsyUserMcpServers()),
  ];
  const seen = new Set<string>();
  return {
    servers: all.filter((s) => !seen.has(s.name) && seen.add(s.name)),
    end: registered.end,
  };
}

/** The command for one turn: the runner, with the request on its stdin. */
export async function buildBrightsyTurn(thread: Thread, input: string | AgentTurnInput): Promise<TurnCommand> {
  if (typeof input !== 'string' && input.isolated) return isolatedBrightsyTurn(thread, input, input.isolated);
  const turn = normalizeTurnInput(input);
  const target = decodeBrightsyTarget(thread.model);
  const auth = await brightsyAccessToken(target.accountId);
  const mcp = await brightsyTurnMcpServers(thread);
  const req: BrightsyTurnRequest = {
    cwd: thread.worktreePath,
    threadId: thread.id,
    ...auth,
    agentId: target.type === 'agent' ? target.id : 'default',
    ...(target.type === 'model' ? { modelId: target.id } : {}),
    planMode: thread.planMode === true,
    permissionMode: permissionMode(thread).claude,
    history: brightsyHistory(thread.messages),
    prompt: turn.prompt,
    instructions: [turn.cachedPrefix, turn.systemPrompt].filter(Boolean).join('\n\n---\n\n'),
    mcpServers: mcp.servers,
    agentRpc: agentRpcConnectFromMetadata(),
  };
  const runner = brightsyRunnerPath();
  const launch = applyNodeLaunch(
    await resolveNodeLaunch(runner),
    runner.endsWith('.ts') ? ['--import', 'tsx', runner] : [runner],
  );
  return {
    file: launch.file,
    args: launch.args,
    cwd: thread.worktreePath,
    // The token and history go on stdin, never on the command line.
    stdin: JSON.stringify(req),
    env: { ...launch.env, SIDEBOARD_APP_DATA: appDataDir() },
    onExit: mcp.end,
  };
}
