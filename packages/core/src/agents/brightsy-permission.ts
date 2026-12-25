/**
 * Which Brightsy tool calls run, which wait for the person, and which are
 * refused. The prompt itself is the one Claude turns use
 * (claude-permission.ts → `permission.ask`), so plan mode, full autonomy,
 * Allow / Deny on the Mac and phone, and "Allow this MCP" behave the same.
 *
 * Default autonomy runs file tools inside the checkout, and asks for a path
 * outside it, a credential file, or a write to settings that run later. There is
 * no vendor CLI or sandbox under the shell, so a command asks unless it is shown
 * to only read inside the checkout (brightsy-shell-gate.ts).
 */
import { relative, resolve, sep } from 'node:path';
import type { AgentRpcConnect } from '../agent-rpc/metadata.js';
import { isAskUserToolName } from '../plan/ask-user.js';
import { claudePermissionResult } from './claude-permission.js';
import { BRIGHTSY_LOCAL_TOOL_NAMES, expandHome, isCredentialPath, resolveToolPath } from './brightsy-local-tools.js';
import { shellNeedsApproval } from './brightsy-shell-gate.js';

export type BrightsyMcpSource = 'sideboard' | 'brightsy' | 'registered' | 'user';

export type BrightsyMcpToolInfo = {
  server: string;
  tool: string;
  /** Where the server was configured. `user` is `~/.brightsy/mcp.json`. */
  source: BrightsyMcpSource;
  /** The tool's `readOnlyHint`. */
  readOnly: boolean;
  /** `readonly: true` on a `~/.brightsy/mcp.json` server. */
  readonlyServer?: boolean;
};

export type BrightsyToolCallInfo = {
  name: string;
  args: Record<string, unknown>;
  mcp?: BrightsyMcpToolInfo;
};

export type BrightsyGate =
  | { kind: 'allow' }
  | { kind: 'deny'; message: string }
  | {
      kind: 'ask';
      title?: string;
      description?: string;
      blockedPath?: string;
      /** Each call asks: no "Allow this MCP", and an earlier one does not cover it. */
      everyCall?: boolean;
      /** What the prompt is told the arguments are, when they must not be shown whole. */
      shownArgs?: Record<string, unknown>;
    };

const PLAN_BLOCKED = 'Plan mode is on, so this action stays blocked.';

/** Sideboard tools that only show something to the person; Plan mode needs them. */
const PLAN_UI_TOOLS = new Set(['ask_user', 'present_plan', 'present_artifact', 'present_schema', 'present_files']);

const allow: BrightsyGate = { kind: 'allow' };

/**
 * Sideboard tools that run code, or change what later commands run. The prompt
 * does not show a tool's arguments, so what is being approved is written here,
 * first: the lists show only the start.
 */
function sideboardToolAsk(tool: string, args: Record<string, unknown>): BrightsyGate | null {
  // The Dev button runs what workspace files say, and those are written unasked.
  if (tool === 'run_dev_script') {
    return {
      kind: 'ask',
      description: "This runs the workspace's Dev script, which runs code from its files.",
      everyCall: true,
    };
  }
  // A variable like BASH_ENV makes a later `ls` run a file, in any project or agent.
  if (tool !== 'set_env' && tool !== 'delete_env') return null;
  const key = String(args.key ?? '');
  const scope = args.scope === 'project' ? 'project' : 'account';
  const value = tool === 'set_env' ? String(args.value ?? '') : '';
  // An empty value deletes the key.
  const what = value ? `${key} = ${maskedValue(value)}` : `Delete ${key}`;
  const reach = scope === 'account' ? 'in every project' : 'in this project';
  return {
    kind: 'ask',
    title: `Allow ${tool}: ${key} (${scope})?`,
    description: `${what}\n\nThis changes the environment of later commands and agent turns ${reach}.`,
    everyCall: true,
    // Values are often keys: the prompt, Needs you, and the phone get only this.
    shownArgs: { key, scope, ...(value ? { value: maskedValue(value) } : {}) },
  };
}

/** A value's length, and its last four characters when that leaves most of it hidden. */
export function maskedValue(value: string): string {
  const size = `${value.length} character${value.length === 1 ? '' : 's'}`;
  return value.length >= 16 ? `(${size}, ending ${value.slice(-4)})` : `(${size})`;
}

/** Writing these changes what git, Sideboard, an editor, or an agent runs later. */
const RUNS_LATER =
  /(^|\/)(\.git(\/|$)|\.husky\/|\.githooks\/|\.mcp\.json$|opencode\.jsonc?$|\.opencode\/|conductor\.json$|\.claude\/(settings[^/]*\.json$|approvals\.yml$|hooks\/|classifiers\/)|\.sideboard\/settings[^/]*\.toml$|\.conductor\/settings[^/]*\.toml$|\.brightsy\/mcp\.json$|\.cursor\/(worktrees\.json$|mcp\.json$|hooks\.json$|hooks\/)|\.codex\/(config\.toml$|hooks\.json$|hooks\/)|\.gemini\/settings\.json$|\.vscode\/tasks\.json$)/i;

async function fileGate(cwd: string, name: string, args: Record<string, unknown>): Promise<BrightsyGate> {
  // Check the argument the tool will use: a second one must not stand in for it.
  const input = String((name === 'Glob' || name === 'Grep' ? args.path : args.file_path) ?? '.');
  const { abs, inside } = await resolveToolPath(cwd, input);
  if (!inside) {
    return { kind: 'ask', blockedPath: abs, description: 'This path is outside the workspace.' };
  }
  if (isCredentialPath(abs)) {
    return { kind: 'ask', blockedPath: abs, description: 'This file usually holds keys. Its contents go to Brightsy.' };
  }
  if (name === 'Edit' || name === 'Write') {
    const root = (await resolveToolPath(cwd, '.')).abs;
    // The name asked for and where it lands: either may be the protected one.
    const names = [relative(root, abs), relative(resolve(cwd), resolve(cwd, expandHome(input)))];
    if (names.some((rel) => RUNS_LATER.test(rel.split(sep).join('/')))) {
      return { kind: 'ask', blockedPath: abs, description: 'This file changes what runs later.' };
    }
  }
  return allow;
}

export async function gateBrightsyTool(
  call: BrightsyToolCallInfo,
  opts: { cwd: string; permissionMode: string },
): Promise<BrightsyGate> {
  const { name, args, mcp } = call;
  if (isAskUserToolName(name)) return allow;
  if (opts.permissionMode === 'bypassPermissions') return allow;
  const plan = opts.permissionMode === 'plan';

  if (mcp) {
    if (plan) {
      const readable =
        (mcp.source === 'sideboard' && (mcp.readOnly || PLAN_UI_TOOLS.has(mcp.tool))) ||
        mcp.readonlyServer === true;
      return readable ? allow : { kind: 'deny', message: PLAN_BLOCKED };
    }
    const guarded = mcp.source === 'sideboard' ? sideboardToolAsk(mcp.tool, args) : null;
    if (guarded) return guarded;
    // Brightsy's own rule for its registry: ask unless the server is readonly.
    return mcp.source === 'user' && !mcp.readonlyServer ? { kind: 'ask' } : allow;
  }

  if (!BRIGHTSY_LOCAL_TOOL_NAMES.has(name)) return { kind: 'deny', message: `Unknown tool: ${name}` };

  if (name === 'Bash') {
    if (plan) return { kind: 'deny', message: PLAN_BLOCKED };
    const command = String(args.command ?? '');
    const why = await shellNeedsApproval(opts.cwd, command);
    if (!why) return allow;
    const line = command.replace(/\s+/g, ' ').trim();
    return {
      kind: 'ask',
      title: `Allow Bash: ${line.length > 120 ? `${line.slice(0, 119)}…` : line}?`,
      // The title is short; the person approves what is written here, in full.
      // The command comes first: the lists show only the start of this.
      description: `${command}\n\n${why}`,
    };
  }

  if (plan && (name === 'Edit' || name === 'Write')) return { kind: 'deny', message: PLAN_BLOCKED };
  const gate = await fileGate(opts.cwd, name, args);
  if (plan && gate.kind === 'ask') return { kind: 'deny', message: PLAN_BLOCKED };
  return gate;
}

/** Decide one call, waiting on the person when it needs them. */
export async function authorizeBrightsyTool(
  call: BrightsyToolCallInfo,
  opts: {
    cwd: string;
    threadId: string;
    permissionMode: string;
    signal?: AbortSignal;
    /** Agent RPC. Null when no desktop is running to show a prompt. */
    rpc?: AgentRpcConnect | null;
    call?: (method: string, params: unknown) => Promise<unknown>;
  },
): Promise<{ allowed: true } | { allowed: false; message: string }> {
  const gate = await gateBrightsyTool(call, opts);
  if (gate.kind === 'allow') return { allowed: true };
  if (gate.kind === 'deny') return { allowed: false, message: gate.message };
  const stopped = new Promise<{ behavior: 'deny'; message: string }>((done) => {
    opts.signal?.addEventListener('abort', () => done({ behavior: 'deny', message: 'The turn was stopped.' }), { once: true });
  });
  const answer = await Promise.race([
    stopped,
    claudePermissionResult({
      permissionMode: opts.permissionMode,
      threadId: opts.threadId,
      // An `mcp__server__` name would let the chat's "Allow this MCP" answer it unasked.
      toolName: gate.everyCall && call.mcp ? call.mcp.tool : call.name,
      toolInput: gate.shownArgs ?? call.args,
      // No server here keeps "Allow this MCP", and an earlier grant, off this prompt.
      mcpServer: gate.everyCall ? undefined : call.mcp?.server,
      ...(opts.call ? { call: opts.call } : {}),
      rpc: opts.rpc ?? undefined,
      options: {
        signal: opts.signal,
        title: gate.title,
        description: gate.description,
        blockedPath: gate.blockedPath,
        // There is no session to keep a folder or command grant in: Allow / Deny only.
        suppressAlwaysAllowRule: !call.mcp || gate.everyCall === true,
      },
    }),
  ]);
  return answer.behavior === 'allow' ? { allowed: true } : { allowed: false, message: answer.message };
}
