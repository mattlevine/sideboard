import { adoptCloudChat, listCloudChats } from '../cloud/cloud-adopt.js';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  stopDetachedJob,
  waitForDetachedJob,
  type WaitForJobResult,
} from '../mcp/wait-for-job.js';
import {
  waitForTurnToolResult,
  type WaitForTurnToolResult,
} from '../mcp/wait-for-turn.js';
import { macosComputerUseRunner, performComputerUse } from '../computer-use/computer-use.js';
import { computerUseEnabled } from '../store/app-settings.js';
import { stampPresentedDecision } from '../orchestrator/agent-block.js';
import { waitEventFields, waitInboxReady } from '../orchestrator/wait-inbox.js';
import { resolveFileRefContent } from '../util/file-ref-node.js';
import { handlePermissionAsk } from './permission-handler.js';
import { createWorkspaceInCloud } from '../cloud/cloud-create.js';
import {
  holdElapsedJobResult,
  holdElapsedTurnResult,
  holdUntilDone,
  LateJobDeltas,
} from './hold.js';
import {
  AGENT_RPC_JOB_HOLD_MAX_MS,
  AGENT_RPC_JOB_SLICE_MS,
  AGENT_RPC_PROTOCOL_VERSION,
} from './protocol.js';

export type AgentRpcNotify = (method: string, params?: unknown) => void;

export type AgentRpcCallContext = {
  /** Unused by job methods — those require an absolute `cwd` in params. */
  cwd: string;
  threadId?: string | null;
  notify: AgentRpcNotify;
};

export type AgentRpcHandler = (
  params: unknown,
  ctx: AgentRpcCallContext,
) => Promise<unknown>;

export type PresentArtifactParams = {
  title: string;
  type: 'html' | 'svg' | 'markdown' | 'react' | 'log';
  artifact_id?: string;
  status?: 'running' | 'ok' | 'failed' | 'idle';
  phase?: string;
  mode?: 'append' | 'replace';
};

export function presentArtifactResult(input: PresentArtifactParams): {
  ok: true;
  artifact_id: string;
  title: string;
  type: PresentArtifactParams['type'];
  status?: PresentArtifactParams['status'];
  phase?: string;
  mode?: 'append' | 'replace';
  message: string;
} {
  const id =
    input.artifact_id?.trim() ||
    `artifact_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
  return {
    ok: true,
    artifact_id: id,
    title: input.title,
    type: input.type,
    status: input.status,
    phase: input.phase,
    mode: input.type === 'log' ? (input.mode ?? 'append') : undefined,
    message:
      input.type === 'log'
        ? 'Log accepted. Same artifact_id appends; send only new lines next time.'
        : 'Artifact accepted. Sideboard desktop opens it in the side column beside chat.',
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function invalidParams(message: string): Error {
  return Object.assign(new Error(message), { rpcCode: -32602 });
}

/**
 * Job methods act on the agent's worktree, not the runtime's cwd. The
 * desktop runs from `/` when packaged, so the client must send `cwd`.
 */
function jobCwd(rec: Record<string, unknown>): string {
  const raw = str(rec.cwd).trim();
  if (!raw) throw invalidParams('cwd is required');
  if (!isAbsolute(raw)) throw invalidParams('cwd must be an absolute path');
  return raw;
}

export async function handleRuntimePing(
  _params: unknown,
  _ctx: AgentRpcCallContext,
): Promise<{ ok: true; protocolVersion: number; pid: number }> {
  return {
    ok: true,
    protocolVersion: AGENT_RPC_PROTOCOL_VERSION,
    pid: process.pid,
  };
}

export async function handlePresentArtifact(
  params: unknown,
  _ctx: AgentRpcCallContext,
): Promise<ReturnType<typeof presentArtifactResult>> {
  const rec = asRecord(params);
  const title = str(rec.title).trim();
  const type = str(rec.type).trim();
  const allowed = ['html', 'svg', 'markdown', 'react', 'log'] as const;
  if (!title) throw invalidParams('title is required');
  if (!allowed.includes(type as (typeof allowed)[number])) {
    throw invalidParams('type must be html, svg, markdown, react, or log');
  }
  const statusRaw = str(rec.status).trim();
  const status = (['running', 'ok', 'failed', 'idle'] as const).includes(
    statusRaw as 'running',
  )
    ? (statusRaw as PresentArtifactParams['status'])
    : undefined;
  const modeRaw = str(rec.mode).trim();
  const mode =
    modeRaw === 'append' || modeRaw === 'replace'
      ? modeRaw
      : undefined;
  const result = presentArtifactResult({
    title,
    type: type as PresentArtifactParams['type'],
    artifact_id: str(rec.artifact_id) || undefined,
    status,
    phase: str(rec.phase) || undefined,
    mode,
  });
  if (rec.needs_decision === true) {
    const threadId =
      str(rec.threadId).trim() || _ctx.threadId?.trim() || undefined;
    stampPresentedDecision(threadId, 'artifact', {
      needs_decision: true,
      title,
      type,
      content: resolveFileRefContent(str(rec.content)),
      artifact_id: result.artifact_id,
    });
    result.message =
      'Artifact accepted. It is on the Needs you list until the person acknowledges it. Stop and wait.';
  }
  return result;
}

export type JobWaitFn = (
  cwd: string,
  id: string,
  opts?: { timeoutMs?: number; until?: () => boolean },
) => Promise<WaitForJobResult>;

/** The caller's queued wake as wait events (`wait-inbox.ts`), on the desktop's orchestrator so the queue change is emitted. */
async function takeCallerEvents(callerId: string | null | undefined, waitingOn?: string) {
  if (!waitInboxReady(callerId)) return {};
  const { getOrchestrator } = await import('../orchestrator/orchestrator.js');
  return waitEventFields(await getOrchestrator().takeWaitEvents(callerId, { waitingOn }));
}

/** Test seam: a shorter hold than `AGENT_RPC_JOB_HOLD_MAX_MS`. */
type HoldOptions = { holdMs?: number };

const lateJobDeltas = new LateJobDeltas();

export async function handleJobWait(
  params: unknown,
  ctx: AgentRpcCallContext,
  waitFn: JobWaitFn = waitForDetachedJob,
  opts: HoldOptions = {},
): Promise<WaitForJobResult> {
  const rec = asRecord(params);
  const id = str(rec.id).trim();
  if (!id) throw invalidParams('id is required');
  const cwd = jobCwd(rec);
  const key = `${cwd}\0${id}`;
  const last = await holdUntilDone({
    holdMs: opts.holdMs ?? AGENT_RPC_JOB_HOLD_MAX_MS,
    sliceMs: AGENT_RPC_JOB_SLICE_MS,
    slice: async (timeoutMs) => {
      const result = await waitFn(cwd, id, { timeoutMs, until: () => waitInboxReady(ctx.threadId) });
      return { ...result, ...(await takeCallerEvents(ctx.threadId)) };
    },
    onProgress: (result) => ctx.notify('runtime.progress', result),
    onLate: (pending) => lateJobDeltas.keep(key, pending),
  });
  return lateJobDeltas.merge(key, last ?? holdElapsedJobResult(id));
}

export async function handleJobStop(
  params: unknown,
  _ctx: AgentRpcCallContext,
): Promise<unknown> {
  const rec = asRecord(params);
  const id = str(rec.id).trim();
  if (!id) throw invalidParams('id is required');
  const reason = str(rec.reason).trim() || undefined;
  return stopDetachedJob(jobCwd(rec), id, reason ? { reason } : undefined);
}

/** `callerId`: the chat whose turn waits; its children's news returns the wait early as `events`. */
export type TurnWaitFn = (
  ref: string,
  timeoutMs: number,
  callerId?: string | null,
) => Promise<WaitForTurnToolResult>;

async function defaultTurnWait(
  ref: string,
  timeoutMs: number,
  callerId?: string | null,
): Promise<WaitForTurnToolResult> {
  const { getOrchestrator } = await import('../orchestrator/orchestrator.js');
  const orch = getOrchestrator();
  const thread = await orch.waitForTurn(ref, timeoutMs, {
    resolveIfStillRunning: true,
    until: () => waitInboxReady(callerId),
  });
  const events = await takeCallerEvents(callerId, thread.id);
  const result = orch.getTurnResult(thread.id);
  return { ...waitForTurnToolResult({
    id: thread.id,
    status: result.status,
    taskState: result.taskState,
    text: result.text,
    lastError: result.lastError,
    stillRunning: result.stillRunning,
    progress: result.progress,
    lastActivityAt: result.lastActivityAt,
    usage: result.usage,
    blockedReason: result.blockedReason,
    blockedSource: result.blockedSource,
  }), ...events };
}

export async function handleTurnWait(
  params: unknown,
  ctx: AgentRpcCallContext,
  waitFn: TurnWaitFn = defaultTurnWait,
  opts: HoldOptions = {},
): Promise<WaitForTurnToolResult> {
  const rec = asRecord(params);
  const ref = str(rec.ref).trim();
  if (!ref) throw invalidParams('ref is required');
  const requested =
    typeof rec.timeoutMs === 'number' && Number.isFinite(rec.timeoutMs)
      ? rec.timeoutMs
      : undefined;
  const cap = opts.holdMs ?? AGENT_RPC_JOB_HOLD_MAX_MS;
  const holdMs =
    requested !== undefined ? Math.min(Math.max(1_000, Math.floor(requested)), cap) : cap;
  const last = await holdUntilDone({
    holdMs,
    sliceMs: AGENT_RPC_JOB_SLICE_MS,
    slice: (timeoutMs) => waitFn(ref, timeoutMs, ctx.threadId ?? null),
    onProgress: (result) => ctx.notify('runtime.progress', result),
  });
  return last ?? holdElapsedTurnResult(ref);
}

async function handleComputerAct(
  params: unknown,
  ctx: AgentRpcCallContext,
): Promise<unknown> {
  const rec = asRecord(params);
  const cwd = str(rec.cwd).trim() || ctx.cwd;
  return performComputerUse({
    enabled: computerUseEnabled(),
    cwd,
    input: rec,
    runner: macosComputerUseRunner,
  });
}

export function createAgentRpcDispatcher(): Record<string, AgentRpcHandler> {
  return {
    'runtime.ping': handleRuntimePing,
    'ui.presentArtifact': handlePresentArtifact,
    'computer.act': handleComputerAct,
    'job.wait': handleJobWait,
    'job.stop': handleJobStop,
    'turn.wait': handleTurnWait,
    'permission.ask': handlePermissionAsk,
    // §9.4: the Lead's create_workspace host:"cloud"; the desktop's cloud client does it, behind the preview switch.
    'cloud.createWorkspace': (params) => createWorkspaceInCloud(params),
    // S3b (§17.3): the Lead's adopt_chat, a compare-and-set on the cloud workspace host.
    'cloud.adoptChat': (params) => adoptCloudChat(params),
    'cloud.chats': async () => listCloudChats(),
  };
}
