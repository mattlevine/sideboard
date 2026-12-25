/**
 * `set_env` and `delete_env` ask the person themselves, the same way for every
 * agent. A stored variable reaches later agent processes in every project (an
 * account `BASH_ENV` makes a later `ls` run a file), so no agent's own approval
 * setting decides it: Codex approves Sideboard's MCP tools, OpenCode's default
 * allows them, Cursor's SDK has no approval hook, and Claude orchestrators
 * allow every Sideboard tool.
 *
 * Plan mode refuses and full autonomy runs, as for any other ask
 * (claude-permission.ts). The prompt shows the key, the scope and a masked
 * value, never the value.
 */
import { AgentRpcClient } from '../agent-rpc/client.js';
import { claudePermissionResult } from '../agents/claude-permission.js';
import { maskedValue } from '../agents/env-mask.js';
import { permissionMode } from '../agents/types.js';
import { readThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { SIDEBOARD_THREAD_ID_ENV } from './profile.js';

export type EnvChange = {
  tool: 'set_env' | 'delete_env';
  /** The stored name: a project key already carries its prefix. */
  key: string;
  scope: 'account' | 'project';
  /** `set_env` only. Empty deletes the key. */
  value?: string;
};

export type EnvChangePrompt = {
  title: string;
  description: string;
  /** What the prompt, Needs you, and the phone are told the arguments are. */
  shownArgs: Record<string, unknown>;
};

export function envChangePrompt(change: EnvChange): EnvChangePrompt {
  const { tool, key, scope } = change;
  const raw = tool === 'set_env' ? (change.value ?? '') : '';
  // A blank value deletes the key (setEnvVar).
  const value = raw.trim() ? raw : '';
  const what = value ? `${key} = ${maskedValue(value)}` : `Delete ${key}`;
  const reach = scope === 'account' ? 'in every project' : 'in this project';
  return {
    title: `Allow ${tool}: ${key} (${scope})?`,
    // The lists show only the start: what changes comes first.
    description: `${what}\n\nThis changes the environment of later commands and agent turns ${reach}.`,
    shownArgs: { key, scope, ...(value ? { value: maskedValue(value) } : {}) },
  };
}

/** The chat that called this MCP server. */
function callingChatId(env: NodeJS.ProcessEnv): string {
  return env[SIDEBOARD_THREAD_ID_ENV]?.trim() || env.SIDEBOARD_ORCHESTRATOR_THREAD_ID?.trim() || '';
}

export type EnvApprovalDeps = {
  env?: NodeJS.ProcessEnv;
  /** Agent RPC; defaults to the running desktop's. */
  call?: (method: string, params: unknown) => Promise<unknown>;
  readThread?: (id: string) => Thread | null;
  /** Aborted when the agent gives up on the tool call. */
  signal?: AbortSignal;
};

/** Ask the person in the calling chat. Resolves once they answer, or it is refused. */
export async function askEnvChange(
  change: EnvChange,
  deps: EnvApprovalDeps = {},
): Promise<{ allowed: true } | { allowed: false; message: string }> {
  const threadId = callingChatId(deps.env ?? process.env);
  // Only an app that started this server itself has no chat; that app's own approval is not ours.
  if (!threadId) return { allowed: false, message: 'Sideboard could not tell which chat to ask. Change it in Settings → Environment.' };
  const thread = (deps.readThread ?? readThread)(threadId);
  if (!thread) return { allowed: false, message: 'Sideboard could not find the chat to ask in.' };
  let client: AgentRpcClient | null = null;
  let call = deps.call;
  if (!call) {
    try {
      client = new AgentRpcClient();
    } catch {
      return { allowed: false, message: 'Sideboard desktop is not running to ask. Change it in Settings → Environment.' };
    }
    call = (method, params) => client!.call(method, params);
  }
  const prompt = envChangePrompt(change);
  let onAbort = (): void => {};
  const stopped = new Promise<{ behavior: 'deny'; message: string }>((done) => {
    onAbort = () => done({ behavior: 'deny', message: 'The call was cancelled.' });
    deps.signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const answer = await Promise.race([
      stopped,
      claudePermissionResult({
        // Read now: the person may have turned Plan on, or full autonomy off, mid-turn.
        permissionMode: permissionMode(thread).claude,
        threadId: thread.id,
        // No MCP server: "Allow this MCP" and an earlier grant never cover this.
        toolName: change.tool,
        toolInput: prompt.shownArgs,
        call,
        options: {
          signal: deps.signal,
          title: prompt.title,
          description: prompt.description,
          // Allow / Deny only: each change asks.
          suppressAlwaysAllowRule: true,
        },
      }),
    ]);
    return answer.behavior === 'allow' ? { allowed: true } : { allowed: false, message: answer.message };
  } finally {
    deps.signal?.removeEventListener('abort', onAbort);
    // Closing the socket takes the prompt down when the call was cancelled.
    client?.close?.();
  }
}
