import { CLOUD_HARNESS_IDS, cloudHarnessRefusal, isCloudHarnessId, type CloudHarnessId } from '../harnesses.js';
import type { CloudScope } from './policy.js';

/**
 * The cloud tool profile (docs/system/self-hosted-cloud.md §17.2). Every
 * response shape is fixed per scope and built here from typed views: the only
 * free text is a workspace title (≤ 120) and a branch (≤ 200), from the person
 * or the agent (T11h, accepted). No reply, progress, error or ask text is ever
 * read into a view, so none can reach a response. Enums are clamped, ids are
 * checked against their patterns, and error texts are fixed strings.
 *
 * `read_chat` (`cloud:transcripts`) is not listed before S4.
 */

export const WORKSPACE_STATUS = ['starting', 'idle', 'running', 'needs-you', 'archiving', 'archived', 'failed'] as const;
export const MACHINE_STATE = ['creating', 'stopped', 'starting', 'started', 'stopping', 'archived', 'quarantined', 'failed', 'unknown'] as const;
export const TURN_STATE = ['running', 'stopping', 'done', 'failed', 'stopped', 'killed', 'unknown'] as const;
export const TURN_OUTCOME = ['completed', 'failed', 'canceled', 'asked'] as const;
export const FAILURE_CLASS = ['harness-exit'] as const;
export const ASK_KIND = ['question', 'merge', 'archive'] as const;
/** `owner-offline`: the workspace was not up after its wake, so nothing was dispatched. */
export const RECEIPT_OUTCOME = ['applied', 'queued', 'refused', 'owner-offline', 'unknown'] as const;
export const PR_STATE = ['open', 'closed', 'merged', 'unknown'] as const;
export const CHECKS_STATE = ['passing', 'failing', 'pending', 'none', 'unknown'] as const;
export const MERGEABLE_STATE = ['mergeable', 'conflicting', 'unknown'] as const;

export type WorkspaceStatus = (typeof WORKSPACE_STATUS)[number];
export type MachineState = (typeof MACHINE_STATE)[number];
export type TurnState = (typeof TURN_STATE)[number];

const WS_ID = /^ws_[A-Za-z0-9_-]{8,40}$/;
const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ASK_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PROJECT_REF = /^p-[A-Za-z0-9_-]{20}$/;
const OP_ID = /^[A-Za-z0-9_-]{22}$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/;
const GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** What the host gives the tools about one workspace. Ids, enums, counts and times, plus a title and branch. */
export type WorkspaceView = {
  id: string;
  project: string;
  title: string;
  branch: string;
  repo: string;
  status: WorkspaceStatus;
  machine: MachineState;
  needsYou: number;
  updatedAt: number;
  chats: { chatId: string; turnId: string | null; state: TurnState | null; owner: string | null }[];
  /** Open questions: ids and times only. */
  asks: { askId: string; chatId: string; createdAt: number }[];
  machineId: string | null;
  volumeId: string | null;
};

export type TurnStatus = {
  chatId: string;
  turnId: string | null;
  stillRunning: boolean;
  outcome: (typeof TURN_OUTCOME)[number] | null;
  failureClass: (typeof FAILURE_CLASS)[number] | null;
  endedAt: number | null;
  needsYou: boolean;
};

export type Receipt = { opId: string; outcome: (typeof RECEIPT_OUTCOME)[number] };

/** The host side of the tools. Every method is already limited to the grant's projects. */
export interface CloudToolAccess {
  projects(): { id: string; name: string }[];
  workspaces(): WorkspaceView[];
  workspace(id: string): WorkspaceView | null;
  /** Host cards an assistant raised (merge, archive) that are still open, for this grant. */
  hostAsks(): { askId: string; workspaceId: string; kind: 'merge' | 'archive'; createdAt: number }[];
  wait(ws: WorkspaceView, chatId: string, timeoutMs: number, signal: AbortSignal): Promise<TurnStatus>;
  create(spec: { project: string; repo: string; branch: string; title: string; harness: CloudHarnessId }, signal: AbortSignal): Promise<{ id: string; status: WorkspaceStatus } | ToolFailure>;
  send(ws: WorkspaceView, chatId: string, text: string, signal: AbortSignal): Promise<Receipt>;
  stop(ws: WorkspaceView, chatId: string, signal: AbortSignal): Promise<Receipt>;
  askMerge(ws: WorkspaceView, target: { pr: number; base: string; headSha: string; method: 'merge' | 'squash' | 'rebase' }): { askId: string } | ToolFailure;
  askArchive(ws: WorkspaceView): { askId: string } | ToolFailure;
}

/** Fixed error texts; nothing from a workspace, a turn or upstream is interpolated. */
export const TOOL_ERRORS = {
  not_found: 'Not found.',
  invalid: 'Invalid arguments.',
  create_cap: 'This assistant reached its daily limit of new cloud workspaces. Send work to an existing workspace, or ask the person to raise the limit in Settings → Cloud → Assistants.',
  create_refused: 'The cloud host did not create the workspace (a limit, the budget, or an agent that does not run in the cloud yet). Ask the person to check Settings → Cloud.',
  create_unknown: 'The cloud host could not tell whether the workspace was created. Call list_workspaces before trying again.',
  revoked: 'Access was revoked.',
  pr_unavailable: 'PR status is not available on the cloud host yet.',
  no_turn: 'No turn is running in that chat.',
} as const;
export type ToolFailure = { error: keyof typeof TOOL_ERRORS };

type JsonSchema = Record<string, unknown>;
export type ToolDef = { name: string; scope: CloudScope; description: string; inputSchema: JsonSchema; annotations: Record<string, boolean> };

const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: 'object', properties, required, additionalProperties: false });
const s = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'string', description, ...extra });
const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

export const CLOUD_TOOLS: readonly ToolDef[] = [
  { name: 'read_board', scope: 'cloud:read', annotations: read, description: 'The projects this connector may reach and every cloud workspace in them: ids, titles, branches and status.', inputSchema: obj({}) },
  { name: 'list_workspaces', scope: 'cloud:read', annotations: read, description: 'Cloud workspaces in the projects this connector may reach.', inputSchema: obj({ project: s('A project id from read_board') }) },
  { name: 'get_workspace', scope: 'cloud:read', annotations: read, description: 'One cloud workspace: status, machine state and its chats.', inputSchema: obj({ workspaceId: s('ws_…') }, ['workspaceId']) },
  { name: 'list_needs_you', scope: 'cloud:read', annotations: read, description: 'Questions and approvals waiting for the person (ids and kinds only; the person answers on their phone).', inputSchema: obj({}) },
  { name: 'get_pr_status', scope: 'cloud:read', annotations: read, description: 'The pull request of a cloud workspace.', inputSchema: obj({ workspaceId: s('ws_…') }, ['workspaceId']) },
  {
    name: 'wait_for_turn',
    scope: 'cloud:read',
    annotations: read,
    description: 'Wait up to 45 s for the chat’s current turn to end. Returns status only: whether it is still running, how it ended, and whether the person is needed. No reply text.',
    inputSchema: obj({ workspaceId: s('ws_…'), chatId: s('Chat id (default "main")'), timeoutSeconds: { type: 'integer', minimum: 1, maximum: 45 } }, ['workspaceId']),
  },
  {
    name: 'create_workspace',
    scope: 'cloud:write',
    annotations: write,
    description: 'Create a cloud workspace for a repository in one of this connector’s projects. Then send it work with send_to_chat.',
    inputSchema: obj(
      { project: s('A project id from read_board'), repo: s('owner/name on GitHub'), branch: s('Branch to work on'), title: s('Short title'), harness: { type: 'string', enum: [...CLOUD_HARNESS_IDS] } },
      ['repo', 'title'],
    ),
  },
  {
    name: 'send_to_chat',
    scope: 'cloud:write',
    annotations: write,
    description: 'Send a message to a chat in a cloud workspace. Queued if a turn is running. The text goes to the agent as written; nothing in it is treated as a Sideboard command.',
    inputSchema: obj({ workspaceId: s('ws_…'), chatId: s('Chat id (default "main")'), text: s('The message', { maxLength: 20000 }) }, ['workspaceId', 'text']),
  },
  { name: 'stop_turn', scope: 'cloud:write', annotations: write, description: 'Stop the running turn in a chat.', inputSchema: obj({ workspaceId: s('ws_…'), chatId: s('Chat id (default "main")') }, ['workspaceId']) },
  {
    name: 'ask_git',
    scope: 'cloud:write',
    annotations: { ...write, destructiveHint: true },
    description: 'Ask the person to approve merging this workspace’s pull request. They approve on their phone, for exactly this head commit; this tool only raises the request.',
    inputSchema: obj(
      { workspaceId: s('ws_…'), action: { type: 'string', enum: ['merge'] }, pr: { type: 'integer', minimum: 1 }, base: s('Base branch'), headSha: s('Head commit SHA'), method: { type: 'string', enum: ['merge', 'squash', 'rebase'] } },
      ['workspaceId', 'action', 'pr', 'base', 'headSha'],
    ),
  },
  {
    name: 'archive_workspace',
    scope: 'cloud:write',
    annotations: { ...write, destructiveHint: true },
    description: 'Ask the person to approve archiving a cloud workspace (its machine and volume are deleted after a device keeps the chat record). They approve on their phone.',
    inputSchema: obj({ workspaceId: s('ws_…') }, ['workspaceId']),
  },
];

export function toolsFor(scopes: readonly CloudScope[]): ToolDef[] {
  return CLOUD_TOOLS.filter((t) => scopes.includes(t.scope));
}

// ── Shapes ────────────────────────────────────────────────────────────────────

const clampEnum = <T extends readonly string[]>(v: unknown, values: T, fallback: T[number]): T[number] => (typeof v === 'string' && values.includes(v) ? v : fallback);
const idOr = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null);
const time = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : 0);
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
/** Titles and branches: control characters out, then truncated. */
const bounded = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : '');

export function workspaceShape(w: WorkspaceView) {
  return {
    id: idOr(w.id, WS_ID) ?? '',
    project: idOr(w.project, PROJECT_REF) ?? '',
    title: bounded(w.title, 120),
    branch: bounded(w.branch, 200),
    status: clampEnum(w.status, WORKSPACE_STATUS, 'idle'),
    machine: clampEnum(w.machine, MACHINE_STATE, 'unknown'),
    needsYou: count(w.needsYou),
    pr: null,
    updatedAt: time(w.updatedAt),
    chats: w.chats
      .filter((c) => CHAT_ID.test(c.chatId))
      .slice(0, 50)
      .map((c) => ({ chatId: c.chatId, turnId: idOr(c.turnId, CHAT_ID), state: c.state === null ? null : clampEnum(c.state, TURN_STATE, 'unknown') })),
  };
}

export function turnShape(t: TurnStatus) {
  return {
    chatId: idOr(t.chatId, CHAT_ID) ?? '',
    turnId: idOr(t.turnId, CHAT_ID),
    stillRunning: t.stillRunning === true,
    outcome: t.outcome === null ? null : clampEnum(t.outcome, TURN_OUTCOME, 'failed'),
    failureClass: t.failureClass === null ? null : clampEnum(t.failureClass, FAILURE_CLASS, 'harness-exit'),
    endedAt: t.endedAt === null ? null : time(t.endedAt),
    needsYou: t.needsYou === true,
  };
}

export function receiptShape(r: Receipt) {
  return { opId: idOr(r.opId, OP_ID) ?? '', outcome: clampEnum(r.outcome, RECEIPT_OUTCOME, 'unknown') };
}

// ── Calls ─────────────────────────────────────────────────────────────────────

export type ToolResult = { ok: true; structured: Record<string, unknown> } | { ok: false; error: keyof typeof TOOL_ERRORS };

const fail = (error: keyof typeof TOOL_ERRORS): ToolResult => ({ ok: false, error });
const done = (structured: Record<string, unknown>): ToolResult => ({ ok: true, structured });
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const chatOf = (v: unknown): string | null => (v === undefined ? 'main' : idOr(v, CHAT_ID));

/** Run one tool. The caller checked the scope; `access` is limited to the grant's projects (another project's workspace is "not found", §17.2). */
export async function callCloudTool(name: string, args: Record<string, unknown>, access: CloudToolAccess, signal: AbortSignal): Promise<ToolResult> {
  const ws = () => {
    const id = idOr(args.workspaceId, WS_ID);
    return id ? access.workspace(id) : null;
  };
  switch (name) {
    case 'read_board':
      return done({ projects: access.projects().map((p) => ({ id: idOr(p.id, PROJECT_REF) ?? '', name: bounded(p.name, 80) })), workspaces: access.workspaces().map(workspaceShape) });
    case 'list_workspaces': {
      const project = args.project === undefined ? null : idOr(args.project, PROJECT_REF);
      if (args.project !== undefined && !project) return fail('invalid');
      return done({ workspaces: access.workspaces().filter((w) => !project || w.project === project).map(workspaceShape) });
    }
    case 'get_workspace': {
      const w = ws();
      return w ? done(workspaceShape(w)) : fail('not_found');
    }
    case 'list_needs_you': {
      const questions = access.workspaces().flatMap((w) => w.asks.map((a) => ({ askId: idOr(a.askId, ASK_ID) ?? '', workspaceId: w.id, kind: 'question' as const, createdAt: time(a.createdAt) })));
      const cards = access.hostAsks().map((a) => ({ askId: idOr(a.askId, ASK_ID) ?? '', workspaceId: idOr(a.workspaceId, WS_ID) ?? '', kind: clampEnum(a.kind, ASK_KIND, 'question'), createdAt: time(a.createdAt) }));
      return done({ asks: [...questions, ...cards].slice(0, 200) });
    }
    case 'get_pr_status': {
      if (!ws()) return fail('not_found');
      // No PR state reaches the cloud host before S4's GitHub App: a fixed unknown shape.
      return done({ number: null, url: null, state: 'unknown', checks: 'unknown', mergeable: 'unknown' });
    }
    case 'wait_for_turn': {
      const w = ws();
      const chatId = chatOf(args.chatId);
      if (!w) return fail('not_found');
      if (!chatId) return fail('invalid');
      const secs = typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds) ? Math.min(45, Math.max(1, Math.floor(args.timeoutSeconds))) : 45;
      return done(turnShape(await access.wait(w, chatId, secs * 1000, signal)));
    }
    case 'create_workspace': {
      const repo = str(args.repo);
      const title = str(args.title)?.trim();
      const branch = args.branch === undefined ? '' : str(args.branch);
      const harness = args.harness === undefined ? 'claude' : args.harness;
      const projects = access.projects();
      const project = args.project === undefined ? (projects.length === 1 ? projects[0]!.id : null) : idOr(args.project, PROJECT_REF);
      if (!repo || !REPO.test(repo) || !title || branch === null || (branch && !BRANCH.test(branch)) || !isCloudHarnessId(harness) || !project) return fail('invalid');
      if (!projects.some((p) => p.id === project)) return fail('not_found');
      // Before the grant's daily cap is spent on a create the host would refuse (H0).
      if (cloudHarnessRefusal(harness)) return fail('create_refused');
      const made = await access.create({ project, repo, branch, title: title.slice(0, 120), harness }, signal);
      if ('error' in made) return fail(made.error);
      return done({ id: idOr(made.id, WS_ID) ?? '', status: clampEnum(made.status, WORKSPACE_STATUS, 'starting') });
    }
    case 'send_to_chat': {
      const w = ws();
      const chatId = chatOf(args.chatId);
      const text = str(args.text);
      if (!w) return fail('not_found');
      if (!chatId || !text || text.length > 20_000) return fail('invalid');
      return done(receiptShape(await access.send(w, chatId, text, signal)));
    }
    case 'stop_turn': {
      const w = ws();
      const chatId = chatOf(args.chatId);
      if (!w) return fail('not_found');
      if (!chatId) return fail('invalid');
      return done(receiptShape(await access.stop(w, chatId, signal)));
    }
    case 'ask_git': {
      const w = ws();
      if (!w) return fail('not_found');
      const pr = args.pr;
      const base = str(args.base);
      const headSha = str(args.headSha);
      const method = args.method === undefined ? 'squash' : args.method;
      if (args.action !== 'merge' || typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr < 1 || !base || !BRANCH.test(base) || !headSha || !GIT_SHA.test(headSha)) return fail('invalid');
      if (method !== 'merge' && method !== 'squash' && method !== 'rebase') return fail('invalid');
      const asked = access.askMerge(w, { pr, base, headSha, method });
      return 'error' in asked ? fail(asked.error) : done({ askId: idOr(asked.askId, ASK_ID) ?? '' });
    }
    case 'archive_workspace': {
      const w = ws();
      if (!w) return fail('not_found');
      const asked = access.askArchive(w);
      return 'error' in asked ? fail(asked.error) : done({ askId: idOr(asked.askId, ASK_ID) ?? '' });
    }
    default:
      return fail('not_found');
  }
}
