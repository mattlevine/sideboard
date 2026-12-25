/**
 * Which Brightsy tool calls run, which wait for the person, and which are
 * refused. The prompt itself is the one Claude turns use
 * (claude-permission.ts → `permission.ask`), so plan mode, full autonomy,
 * Allow / Deny on the Mac and phone, and "Allow this MCP" behave the same.
 *
 * Default autonomy mirrors a Claude worktree turn: files and shell inside the
 * checkout run; anything reaching outside it asks. Claude Code also has its own
 * safety checks under that; Brightsy has no CLI for them, so destructive
 * commands, credential files, and writes to git or agent settings ask here.
 * The shell is not sandboxed: the path check reads the command text.
 */
import { existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { basename, relative, sep } from 'node:path';
import type { AgentRpcConnect } from '../agent-rpc/metadata.js';
import { isAskUserToolName } from '../plan/ask-user.js';
import { claudePermissionResult } from './claude-permission.js';
import { BRIGHTSY_LOCAL_TOOL_NAMES, expandHome, isCredentialPath, resolveToolPath } from './brightsy-local-tools.js';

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
  | { kind: 'ask'; title?: string; description?: string; blockedPath?: string };

const PLAN_BLOCKED = 'Plan mode is on, so this action stays blocked.';

/** Sideboard tools that only show something to the person; Plan mode needs them. */
const PLAN_UI_TOOLS = new Set(['ask_user', 'present_plan', 'present_artifact', 'present_schema', 'present_files']);

const allow: BrightsyGate = { kind: 'allow' };

const DESTRUCTIVE: Array<[RegExp, string]> = [
  [/\b(sudo|doas)\b/, 'runs as another user'],
  [/\brm\b(?:\s+-[A-Za-z]+)*\s+-[A-Za-z]*[rR][A-Za-z]*|\brm\b[^|&;\n]*\s--recursive\b/, 'deletes recursively'],
  [/\bfind\b[^|&;\n]*\s-delete\b/, 'deletes files it finds'],
  [/\b(mkfs|shutdown|reboot|halt|poweroff)\b|\bdd\s+if=|\bdiskutil\s+(erase|partition)/, 'changes the machine'],
  [/\b(curl|wget)\b[^\n]*\|\s*(ba|z)?sh\b/, 'runs a downloaded script'],
  [/\bgit\b[^|&;\n]*\bpush\b[^|&;\n]*(\s--force|\s-[A-Za-z]*f\b|\s\+\S)/, 'force pushes'],
  [/\bgit\b[^|&;\n]*\b(reset\s+[^|&;\n]*--hard|clean\s+[^|&;\n]*-[A-Za-z]*f)/, 'discards local work'],
];

const SYSTEM_PREFIXES = ['/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/usr/', '/bin/', '/sbin/', '/opt/homebrew/', '/tmp/', '/private/tmp/'];

/** A command naming one of these may change what git or an agent runs later. */
const SHELL_PROTECTED = /(^|\/)(\.git\/(hooks|config)|\.claude\/(settings|approvals)|\.sideboard\/settings|\.conductor\/settings|\.brightsy\/mcp\.json)/;

/** Why a shell command should wait for the person, or null. */
export async function shellNeedsApproval(cwd: string, command: string): Promise<string | null> {
  for (const [pattern, why] of DESTRUCTIVE) {
    if (pattern.test(command)) return `This command ${why}.`;
  }
  for (const raw of command.split(/[\s;&|()<>`]+/)) {
    const token = raw
      .replace(/^(--?[A-Za-z][\w-]*|[A-Za-z_]\w*)=/, '')
      .replace(/^["']+|["']+$/g, '')
      .replace(/^\$\{?HOME\}?(?=\/|$)/, '~');
    if (!token) continue;
    if (isCredentialPath(token)) return `This command names a credential file (${basename(token)}).`;
    if (SHELL_PROTECTED.test(token)) return `This command names a file that changes what runs later (${token}).`;
    const absolute = token.startsWith('/') || token === '~' || token.startsWith('~/');
    if (!absolute && !token.split('/').includes('..')) continue;
    if (SYSTEM_PREFIXES.some((p) => token === p.replace(/\/$/, '') || token.startsWith(p))) continue;
    if (token.startsWith(`${tmpdir()}${sep}`)) continue;
    // `/api/` in a grep or awk pattern is not a path: nothing is at its root.
    const expanded = expandHome(token);
    if (expanded.startsWith('/') && expanded !== homedir()) {
      const top = expanded.split('/')[1];
      if (top && !existsSync(`/${top}`)) continue;
    }
    if (!(await resolveToolPath(cwd, token)).inside) {
      return `This command names a path outside the workspace (${token}).`;
    }
  }
  return null;
}

/** Writing these changes what git, Sideboard, or an agent will run later. */
function isProtectedWrite(cwd: string, abs: string): boolean {
  const rel = relative(cwd, abs).split(sep).join('/');
  return (
    /(^|\/)\.git(\/|$)/.test(rel) ||
    /(^|\/)\.(claude\/settings[^/]*\.json|claude\/approvals\.yml|sideboard\/settings[^/]*\.toml|conductor\/settings[^/]*\.toml|brightsy\/mcp\.json)$/.test(rel)
  );
}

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
    if (isProtectedWrite(root, abs)) {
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
      description: why,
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
      toolName: call.name,
      toolInput: call.args,
      mcpServer: call.mcp?.server,
      ...(opts.call ? { call: opts.call } : {}),
      rpc: opts.rpc ?? undefined,
      options: {
        signal: opts.signal,
        title: gate.title,
        description: gate.description,
        blockedPath: gate.blockedPath,
        // There is no session to keep a folder or command grant in: Allow / Deny only.
        suppressAlwaysAllowRule: !call.mcp,
      },
    }),
  ]);
  return answer.behavior === 'allow' ? { allowed: true } : { allowed: false, message: answer.message };
}
