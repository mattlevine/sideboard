import { COMPUTER_USE_ACTIONS, COMPUTER_USE_DESCRIPTION, COMPUTER_USE_FIELDS } from '../computer-use/computer-use.js';
import { EVIDENCE_SIDES } from '../computer-use/evidence.js';
import { isDetachedJobRunning } from '../mcp/wait-for-job.js';
import { AgentRpcClient } from './client.js';
import {
  alreadyWaitingJobResult,
  holdElapsedJobResult,
  holdElapsedTurnResult,
  LATE,
  LateJobDeltas,
  withDeadline,
} from './hold.js';
import type { AgentRpcConnect } from './metadata.js';
import { AGENT_RPC_CALL_GUARD_MS, AGENT_RPC_HOLD_CLIENT_GUARD_MS } from './protocol.js';

export const PILOT_TOOL_NAMES = [
  'present_artifact',
  'wait_for_job',
  'stop_job',
  'computer_use',
] as const;

export type PilotToolName = (typeof PILOT_TOOL_NAMES)[number];

/** Parameter text shared by the Agent RPC schemas and the MCP registrations. */
export const PILOT_TOOL_FIELDS = {
  title: 'Pane title',
  content: 'Full document; for log, only new lines',
  artifactId: 'Stable pane id. Required for log.',
  phase: 'Log subtitle',
  mode: 'log only. Default append',
  needsDecision:
    'True when the person must acknowledge it before you continue; stop and wait.',
  jobId: 'Job id passed to detached-job.cjs start',
  stopReason: 'Why you stopped it',
} as const;


export const PILOT_TOOL_DESCRIPTIONS: Record<PilotToolName, string> = {
  present_artifact:
    'Show a document or a live log in Sideboard’s side column instead of pasting it in chat. react is one default-export component importing only react and react-dom. log appends to the pane with the same artifact_id. html, svg, and react follow the app’s light/dark theme (root data-theme).',
  wait_for_job:
    'Wait up to about 45s (2 minutes on Agent RPC) for a detached-job.cjs job. Returns new output as delta. While stillRunning, call again, or stop_job if it is hung. When false, ok or failed is the result.',
  stop_job:
    'Stop a detached job that is hung or doing the wrong thing. It ends as failed.',
  computer_use: COMPUTER_USE_DESCRIPTION,
};

export const WAIT_FOR_TURN_DESCRIPTION =
  'Wait for a chat’s current or queued turn, up to about 45s (2 minutes on Agent RPC). taskState: submitted, working, input-required, completed, failed, canceled. While stillRunning, progress is the live step; call again. blockedReason: why it waits on a person. failed: lastError; failureClass auth, quota, or refused is not retryable. Finished: this turn’s text and usage (tokens, costUsd). May return early with events from your other chats.';

export const WAIT_FOR_TURN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ref: {
      type: 'string',
      description: 'Workspace chat id or ref (not the orchestrator)',
    },
    timeoutMs: {
      type: 'number',
      description: 'Hold cap in ms',
    },
  },
  required: ['ref'],
};

export const PILOT_TOOL_SCHEMAS: Record<PilotToolName, Record<string, unknown>> = {
  present_artifact: {
    type: 'object',
    properties: {
      title: { type: 'string', description: PILOT_TOOL_FIELDS.title },
      type: {
        type: 'string',
        enum: ['html', 'svg', 'markdown', 'react', 'log'],
      },
      content: { type: 'string', description: PILOT_TOOL_FIELDS.content },
      artifact_id: { type: 'string', description: PILOT_TOOL_FIELDS.artifactId },
      status: {
        type: 'string',
        enum: ['running', 'ok', 'failed', 'idle'],
      },
      phase: { type: 'string', description: PILOT_TOOL_FIELDS.phase },
      mode: { type: 'string', enum: ['append', 'replace'], description: PILOT_TOOL_FIELDS.mode },
      needs_decision: { type: 'boolean', description: PILOT_TOOL_FIELDS.needsDecision },
    },
    required: ['title', 'type', 'content'],
  },
  wait_for_job: {
    type: 'object',
    properties: {
      id: { type: 'string', description: PILOT_TOOL_FIELDS.jobId },
    },
    required: ['id'],
  },
  computer_use: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [...COMPUTER_USE_ACTIONS],
      },
      x: { type: 'number', description: COMPUTER_USE_FIELDS.x },
      y: { type: 'number', description: COMPUTER_USE_FIELDS.y },
      full: { type: 'boolean', description: COMPUTER_USE_FIELDS.full },
      windowId: { type: 'number', description: COMPUTER_USE_FIELDS.windowId },
      text: { type: 'string' },
      key: { type: 'string' },
      modifiers: {
        type: 'array',
        items: { type: 'string' },
        description: COMPUTER_USE_FIELDS.modifiers,
      },
      dx: { type: 'number', description: COMPUTER_USE_FIELDS.dx },
      dy: { type: 'number', description: COMPUTER_USE_FIELDS.dy },
      evidence: {
        type: 'string',
        enum: [...EVIDENCE_SIDES],
        description: COMPUTER_USE_FIELDS.evidence,
      },
      label: { type: 'string', description: COMPUTER_USE_FIELDS.label },
      window: { type: 'string', description: COMPUTER_USE_FIELDS.window },
    },
    required: ['action'],
  },
  stop_job: {
    type: 'object',
    properties: {
      id: { type: 'string', description: PILOT_TOOL_FIELDS.jobId },
      reason: { type: 'string', description: PILOT_TOOL_FIELDS.stopReason },
    },
    required: ['id'],
  },
};

export function jsonToolResult(value: unknown): string {
  return JSON.stringify(value);
}

export function jsonToolError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return jsonToolResult({ ok: false, error: message });
}

export type PilotRpcExecutorsOptions = {
  cwd: string;
  rpc: AgentRpcConnect;
  /** Calling chat id so needs_decision artifacts stamp Needs you. */
  threadId?: string | null;
  onProgress?: (params: unknown, toolCallId?: string) => void;
  /** Test seams for the hook-side bounds in `protocol.ts`. */
  holdGuardMs?: number;
  callGuardMs?: number;
};

export type PilotToolContext = { toolCallId?: string };

export type PilotRpcExecutors = {
  present_artifact: (
    args: Record<string, unknown>,
    context?: PilotToolContext,
  ) => Promise<string>;
  wait_for_job: (
    args: Record<string, unknown>,
    context?: PilotToolContext,
  ) => Promise<string>;
  stop_job: (
    args: Record<string, unknown>,
    context?: PilotToolContext,
  ) => Promise<string>;
  computer_use: (
    args: Record<string, unknown>,
    context?: PilotToolContext,
  ) => Promise<string>;
  wait_for_turn: (
    args: Record<string, unknown>,
    context?: PilotToolContext,
  ) => Promise<string>;
  close: () => void;
};

/** Shared execute() for harness hooks. Never throws into the runner. */
export function createPilotRpcExecutors(
  opts: PilotRpcExecutorsOptions,
): PilotRpcExecutors {
  const client = new AgentRpcClient(opts.rpc);
  let waitToolCallId: string | undefined;
  if (opts.onProgress) {
    const onProgress = opts.onProgress;
    client.onNotify((msg) => {
      if (msg.method === 'runtime.progress') onProgress(msg.params, waitToolCallId);
    });
  }

  const holdGuardMs = opts.holdGuardMs ?? AGENT_RPC_HOLD_CLIENT_GUARD_MS;
  const callGuardMs = opts.callGuardMs ?? AGENT_RPC_CALL_GUARD_MS;
  const lateDeltas = new LateJobDeltas();
  /** Jobs a `wait_for_job` call of this turn is holding on now. */
  const holding = new Set<string>();

  /** A held wait: bounded by the hold guard, and still running when late. */
  type Held = {
    onLate: (pending: Promise<unknown>) => unknown;
    onTime?: (result: unknown) => unknown;
  };

  /**
   * Every call is bounded here, on this process's timers, so a late reply
   * (desktop stalled, Mac asleep) never surfaces as a transport timeout. A
   * held wait past its guard returns `stillRunning: true`.
   */
  const call = async (
    method: string,
    args: Record<string, unknown>,
    held?: Held,
  ): Promise<string> => {
    try {
      const pending = client.call(method, args);
      const guardMs = held ? holdGuardMs : callGuardMs;
      const result = await withDeadline(pending, guardMs);
      if (result !== LATE) return jsonToolResult(held?.onTime ? held.onTime(result) : result);
      if (held) return jsonToolResult(held.onLate(pending));
      throw new Error(`Sideboard did not answer ${method} within ${guardMs / 1000}s`);
    } catch (err) {
      return jsonToolError(err);
    }
  };
  const callJob = (
    method: string,
    args: Record<string, unknown>,
    held?: Held,
  ): Promise<string> => call(method, { ...args, cwd: opts.cwd }, held);
  const trimmed = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

  const threadId = opts.threadId?.trim() || undefined;
  return {
    present_artifact: (args) =>
      call('ui.presentArtifact', {
        ...args,
        ...(threadId && !args.threadId ? { threadId } : {}),
      }),
    wait_for_job: async (args, context) => {
      const id = trimmed(args.id);
      // A batch of waits on one job overlaps (`claude-sdk-tools.ts` marks the
      // tool read-only so Claude runs them at once): only the first holds.
      // A finished job goes through, so it is never reported as running.
      const first = !holding.has(id);
      if (!first && isDetachedJobRunning(opts.cwd, id)) {
        return jsonToolResult(alreadyWaitingJobResult(id));
      }
      if (first) holding.add(id);
      const prev = waitToolCallId;
      waitToolCallId =
        typeof context?.toolCallId === 'string' ? context.toolCallId : undefined;
      try {
        // The calling chat: an orchestrator's wait takes its children's news (`wait-inbox.ts`).
        const params = {
          ...args,
          ...(threadId ? { threadId } : {}),
          // A late reply's lines are still owed: the desktop reads one slice, to keep them in order.
          ...(lateDeltas.owes(id) ? { catchUp: true } : {}),
        };
        return await callJob('job.wait', params, {
          onLate: (pending) => {
            lateDeltas.keep(id, pending);
            return holdElapsedJobResult(id);
          },
          onTime: (result) => lateDeltas.merge(id, result),
        });
      } finally {
        waitToolCallId = prev;
        if (first) holding.delete(id);
      }
    },
    stop_job: (args) => callJob('job.stop', args),
    computer_use: (args) => callJob('computer.act', args),
    wait_for_turn: async (args, context) => {
      const prev = waitToolCallId;
      waitToolCallId =
        typeof context?.toolCallId === 'string' ? context.toolCallId : undefined;
      try {
        return await call('turn.wait', { ...args, ...(threadId ? { threadId } : {}) }, {
          onLate: () => holdElapsedTurnResult(trimmed(args.ref)),
        });
      } finally {
        waitToolCallId = prev;
      }
    },
    close: () => client.close(),
  };
}
