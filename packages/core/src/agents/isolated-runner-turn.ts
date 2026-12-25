import { ACP_HARNESSES, isAcpHarnessId } from './acp-harness.js';
import type { AcpTurnRequest } from './acp-runner.js';
import { acpPriorTranscript, acpUserStdioServers } from './acp-protocol.js';
import { brightsyHistory } from './brightsy-history.js';
import type { BrightsyTurnRequest } from './brightsy-loop.js';
import { decodeBrightsyTarget } from './brightsy-targets.js';
import type { CursorTurnRequest } from './cursor-turn-request.js';
import { mcpJsonEntries } from './registered-mcp.js';
import { dropCachedPrefixOnResume, flattenTurnInput, normalizeTurnInput, type AgentTurnInput, type IsolatedLaunch } from './turn-input.js';
import { permissionMode, type TurnCommand } from './types.js';
import type { Thread } from '../types/thread.js';

/**
 * Cloud turns (docs/system/self-hosted-cloud.md §27.2, slice H0) for the
 * harnesses that run through one of core's runner scripts: Copilot and
 * Antigravity (ACP), Cursor and Brightsy. As isolated-turn.ts does for Claude
 * and Codex, nothing is looked up for the process's user: no `~/.cursor`, no
 * `agy` or Brightsy sign-in, no user MCP servers, no agent RPC endpoint. A
 * credential is read from the launch env, which the vault slot filled.
 *
 * Sideboard's own tools come to these through slice F2, not here.
 */

/** Core is a production dependency of the workspace image, so its runner scripts are here. */
export const CLOUD_RUNNER_DIR = '/app/node_modules/@sideboard-ai/core/dist/agents';
const CLOUD_NODE = '/usr/local/bin/node';

function runnerCommand(thread: Thread, launch: IsolatedLaunch, name: string, req: object): TurnCommand {
  return {
    file: CLOUD_NODE,
    args: ['--no-warnings', `${launch.runnerDir ?? CLOUD_RUNNER_DIR}/${name}-runner.js`],
    cwd: thread.worktreePath,
    // The credential and history go on stdin, never on the command line.
    stdin: JSON.stringify(req),
  };
}

export function isolatedAcpTurn(thread: Thread, input: AgentTurnInput, launch: IsolatedLaunch): TurnCommand {
  if (!isAcpHarnessId(thread.acpHarness)) throw new Error('an ACP chat names its harness');
  const spec = ACP_HARNESSES[thread.acpHarness];
  const sessionId = thread.sessionId?.trim() || null;
  const req: AcpTurnRequest = {
    prompt: flattenTurnInput(input),
    resumePrompt: flattenTurnInput(dropCachedPrefixOnResume(input, sessionId)),
    transcript: acpPriorTranscript(thread.messages ?? []),
    cwd: thread.worktreePath,
    sessionId,
    harness: spec.id,
    // The name on PATH (the image links it), never a lookup of this user's installs.
    command: spec.bin,
    args: spec.args,
    mcpServers: acpUserStdioServers(mcpJsonEntries((launch.servers ?? []).filter((s) => s.transport === 'stdio')), new Set()),
    planMode: thread.planMode,
    autonomy: thread.autonomy,
  };
  return runnerCommand(thread, launch, 'acp', req);
}

export function isolatedCursorTurn(thread: Thread, input: AgentTurnInput, launch: IsolatedLaunch): TurnCommand {
  const agentId = thread.sessionId?.trim() || null;
  const prompt = flattenTurnInput(dropCachedPrefixOnResume(input, agentId));
  const fullPrompt = flattenTurnInput(input);
  const apiKey = launch.env.CURSOR_API_KEY || undefined;
  const req: CursorTurnRequest = {
    prompt,
    ...(fullPrompt !== prompt ? { freshPrompt: fullPrompt } : {}),
    cwd: thread.worktreePath,
    threadId: thread.id,
    agentId,
    model: thread.model,
    effort: thread.effort,
    fast: thread.fast,
    planMode: thread.planMode,
    ...(apiKey ? { apiKey } : {}),
    // Nothing ambient: no `~/.cursor/mcp.json`, no project's MCP.
    isolateAmbientMcp: true,
    ...((launch.servers ?? []).length > 0 ? { mcpServers: mcpJsonEntries(launch.servers ?? []) as NonNullable<CursorTurnRequest['mcpServers']> } : {}),
  };
  return runnerCommand(thread, launch, 'cursor', req);
}

export function isolatedBrightsyTurn(thread: Thread, input: AgentTurnInput, launch: IsolatedLaunch): TurnCommand {
  const turn = normalizeTurnInput(input);
  const target = decodeBrightsyTarget(thread.model);
  const accessToken = launch.env.BRIGHTSY_ACCESS_TOKEN;
  const accountId = launch.env.BRIGHTSY_ACCOUNT_ID || target.accountId;
  if (!accessToken || !accountId) throw new Error('Brightsy has no sign-in in this workspace');
  const req: BrightsyTurnRequest = {
    cwd: thread.worktreePath,
    threadId: thread.id,
    // Fixed: a project's variable must not choose where the access token is sent. A team's own endpoint is H5's.
    endpoint: 'https://brightsy.ai',
    accountId,
    accessToken,
    agentId: target.type === 'agent' ? target.id : 'default',
    ...(target.type === 'model' ? { modelId: target.id } : {}),
    planMode: thread.planMode === true,
    permissionMode: permissionMode(thread).claude,
    // The API is stateless: each turn resends the chat's history.
    history: brightsyHistory(thread.messages),
    prompt: turn.prompt,
    instructions: [turn.cachedPrefix, turn.systemPrompt].filter(Boolean).join('\n\n---\n\n'),
    mcpServers: [],
    agentRpc: null,
  };
  return runnerCommand(thread, launch, 'brightsy', req);
}
