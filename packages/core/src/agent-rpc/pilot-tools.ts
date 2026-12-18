import { COMPUTER_USE_ACTIONS, COMPUTER_USE_DESCRIPTION, COMPUTER_USE_FIELDS } from '../computer-use/computer-use.js';
import { EVIDENCE_SIDES } from '../computer-use/evidence.js';
import { AgentRpcClient } from './client.js';
import {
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
  content: 'Full document. For log, only new lines; empty updates status only.',
  artifactId: 'Stable pane id. Required for log.',
  phase: 'Log subtitle',
  mode: 'log only. Default append',
  needsDecision:
    'True when the person must acknowledge it before you continue. It joins Needs you; stop and wait.',
  jobId: 'Job id passed to detached-job.cjs start',
  stopReason: 'Why you stopped it',
} as const;


export const PILOT_TOOL_DESCRIPTIONS: Record<PilotToolName, string> = {
  present_artifact:
    'Show a document or a live log in Sideboard’s side column. html, svg, markdown, and react replace the pane; do not also paste the body in chat. react is one default-export component that imports only react and react-dom. log appends to the pane with the same artifact_id. html, svg, and react follow Sideboard’s light/dark theme (root data-theme, matching prefers-color-scheme); a page with no colors gets a readable default.',
  wait_for_job:
    'Wait for a detached job started with detached-job.cjs, for up to about 45s on MCP or 2 minutes on Agent RPC. Returns new output as delta, which Sideboard appends to the job’s log pane. stillRunning true means it has not finished: call again, or stop_job if it is hung; ending the turn sends the person nothing later. When false, ok or failed is the result.',
  stop_job:
    'Stop a detached job that is hung, silent, or doing the wrong thing. It ends as failed with its last output.',
  computer_use: COMPUTER_USE_DESCRIPTION,
};

export const WAIT_FOR_TURN_DESCRIPTION =
  'Wait for a chat’s current or queued turn to finish. Returns a progress snapshot instead after about 45s on MCP or 2 minutes on Agent RPC. taskState is submitted, working, input-required (ask_user), completed, failed, or canceled. stillRunning is true for submitted and working; text and usage are then empty. blockedReason says why the chat waits on a person. On failed, lastError and text give the failure; failureClass auth, quota, or refused will not pass on retry. When finished, text is this turn’s reply and usage is its tokens and costUsd (sessionCostUsd is the provider session total). lastActivityAt is the latest transcript stamp. May return early with events: news from your other chats, delivered here instead of a later turn.';

export const WAIT_FOR_TURN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    ref: {
      type: 'string',
      description: 'Workspace chat id or ref (not the orchestrator)',
    },
    timeoutMs: {
      type: 'number',
      description: 'Hold cap in ms. The runtime max wins.',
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
      const prev = waitToolCallId;
      waitToolCallId =
        typeof context?.toolCallId === 'string' ? context.toolCallId : undefined;
      try {
        const id = trimmed(args.id);
        // The calling chat: an orchestrator's wait takes its children's news (`wait-inbox.ts`).
        return await callJob('job.wait', { ...args, ...(threadId ? { threadId } : {}) }, {
          onLate: (pending) => {
            lateDeltas.keep(id, pending);
            return holdElapsedJobResult(id);
          },
          onTime: (result) => lateDeltas.merge(id, result),
        });
      } finally {
        waitToolCallId = prev;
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
