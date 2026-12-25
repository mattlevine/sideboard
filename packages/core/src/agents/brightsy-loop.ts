/**
 * One Brightsy turn with local tools: post the history and tool schemas, run
 * the calls the model chooses, post their results back, and repeat until the
 * model answers without calling one of ours. Events are the NDJSON shapes
 * `brightsy chat --json` prints, so `parseBrightsyCliLine` reads them.
 */
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentRpcConnect } from '../agent-rpc/metadata.js';
import { fitBrightsyMessages } from './brightsy-budget.js';
import {
  BRIGHTSY_LOCAL_TOOL_NAMES,
  BRIGHTSY_READ_TOOLS,
  BRIGHTSY_WRITE_TOOLS,
  executeBrightsyLocalTool,
  type BrightsyToolOutcome,
} from './brightsy-local-tools.js';
import { connectBrightsyMcp, type BrightsyMcpServerSpec, type BrightsyMcpSession } from './brightsy-mcp.js';
import { authorizeBrightsyTool, gateBrightsyTool } from './brightsy-permission.js';
import {
  createBrightsyStream,
  pullSseFrames,
  type BrightsyMessage,
  type BrightsyToolDefinition,
  type StreamedCall,
  type StreamedRound,
} from './brightsy-protocol.js';
import { spillToolResultToCli } from './tool-result-clip.js';

export type BrightsyTurnRequest = {
  cwd: string;
  threadId: string;
  endpoint: string;
  accountId: string;
  accessToken: string;
  agentId: string;
  /** Direct model completion; the agent is then `default`. */
  modelId?: string;
  planMode: boolean;
  /** `permissionMode(thread).claude`: plan, acceptEdits, or bypassPermissions. */
  permissionMode: string;
  history: BrightsyMessage[];
  prompt: string;
  /** Sideboard's standing directives. Sent with `context`, not as chat text. */
  instructions: string;
  mcpServers: BrightsyMcpServerSpec[];
  agentRpc: AgentRpcConnect | null;
};

export type BrightsyTurnDeps = {
  fetch?: typeof fetch;
  connectMcp?: typeof connectBrightsyMcp;
  /** Agent RPC call for `permission.ask`; defaults to `req.agentRpc`. */
  permissionCall?: (method: string, params: unknown) => Promise<unknown>;
  /** A newer access token after a 401. */
  refreshToken?: () => Promise<string | null>;
  signal?: AbortSignal;
};

export type BrightsyLine = Record<string, unknown> & { type: string };

const MAX_ROUNDS = 200;
/** What the model sees of one result. The chat stores less (tool-result-clip). */
const MODEL_RESULT_MAX_CHARS = 30_000;
const PROJECT_DOC_MAX_CHARS = 24_000;
/** The messages of one request, in characters of JSON: history plus this turn's steps. */
export const BRIGHTSY_REQUEST_MAX_CHARS = 320_000;
/** Image follow-ups kept; image data is not counted above. */
const IMAGE_MESSAGES_KEPT = 2;

const runFile = promisify(execFile);

async function projectDoc(cwd: string): Promise<string> {
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    const text = await readFile(join(cwd, name), 'utf8').catch(() => '');
    if (!text.trim()) continue;
    const clipped = text.length > PROJECT_DOC_MAX_CHARS
      ? `${text.slice(0, PROJECT_DOC_MAX_CHARS)}\n…[read ${name} for the rest]`
      : text;
    return `${name}:\n${clipped}`;
  }
  return '';
}

/** Other agents load `.claude/skills` themselves; name them so this one can Read them. */
async function repoSkills(cwd: string): Promise<string> {
  const entries = await readdir(join(cwd, '.claude', 'skills'), { withFileTypes: true }).catch(() => []);
  const names = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  return names.length
    ? `Repo skills (Read .claude/skills/<name>/SKILL.md when one fits the task): ${names.join(', ')}`
    : '';
}

export async function brightsyWorkspaceContext(req: Pick<BrightsyTurnRequest, 'cwd' | 'planMode'>): Promise<string> {
  const status = await runFile('git', ['status', '-sb'], { cwd: req.cwd, timeout: 5_000 })
    .then((r) => r.stdout.trim().split('\n').slice(0, 40).join('\n'))
    .catch(() => '');
  return [
    `You are a coding agent working in a local checkout on the person's Mac, through Sideboard.\nWorkspace: ${req.cwd}`,
    'Read, Write, Edit, Glob, Grep, Bash and the mcp__ tools act on this Mac. Your other tools run on Brightsy and cannot see these files.',
    'A Bash command waits for the person unless it only reads the workspace, so search with Grep and Glob and read with Read.',
    req.planMode
      ? 'Plan mode is on: only reading tools run. Present the plan with mcp__sideboard__present_plan, not create_plan.'
      : '',
    status ? `git status:\n${status}` : '',
    await projectDoc(req.cwd),
    await repoSkills(req.cwd),
  ]
    .filter(Boolean)
    .join('\n\n');
}

async function toolDefinitions(
  req: BrightsyTurnRequest,
  mcp: BrightsyMcpSession,
): Promise<BrightsyToolDefinition[]> {
  const local = req.planMode ? BRIGHTSY_READ_TOOLS : [...BRIGHTSY_READ_TOOLS, ...BRIGHTSY_WRITE_TOOLS];
  if (!req.planMode) return [...local, ...mcp.definitions];
  const readable: BrightsyToolDefinition[] = [];
  for (const def of mcp.definitions) {
    const info = mcp.info(def.function.name);
    const gate = await gateBrightsyTool(
      { name: def.function.name, args: {}, ...(info ? { mcp: info } : {}) },
      { cwd: req.cwd, permissionMode: 'plan' },
    );
    if (gate.kind === 'allow') readable.push(def);
  }
  return [...local, ...readable];
}

function parseArgs(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function clipForModel(content: string, cwd: string, name: string): string {
  if (content.length <= MODEL_RESULT_MAX_CHARS) return content;
  const head = content.slice(0, MODEL_RESULT_MAX_CHARS);
  // A file read is already on disk; anything else is kept so it can be read in slices.
  const spilled = name === 'Read' ? null : spillToolResultToCli(content, { cwd, prefix: name });
  return `${head}\n…[${content.length - head.length} more characters${spilled ? `; full output: ${spilled}` : ''}]`;
}

async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
  const error = body.error as { message?: unknown } | string | undefined;
  const text =
    (typeof error === 'object' && error?.message) || (typeof error === 'string' && error) || body.message;
  return `Brightsy request failed (HTTP ${res.status})${text ? `: ${String(text)}` : ''}`;
}

const RETRYABLE = new Set([429, 502, 503, 504]);

type UiCall = StreamedCall & { uiId?: string };

export async function runBrightsyTurn(
  req: BrightsyTurnRequest,
  emit: (line: BrightsyLine) => void,
  deps: BrightsyTurnDeps = {},
): Promise<number> {
  const http = deps.fetch ?? fetch;
  const signal = deps.signal;
  const stopped = () => signal?.aborted === true;
  const endpoint = req.endpoint.replace(/\/$/, '');
  const agentPath = `${endpoint}/api/v1beta/agent/${encodeURIComponent(req.modelId ? 'default' : req.agentId)}/chat/completion`;
  let token = req.accessToken;
  let requestId = '';

  const mcp = await (deps.connectMcp ?? connectBrightsyMcp)(req.mcpServers, {
    cwd: req.cwd,
    onError: (server, message) =>
      emit({ type: 'thinking', text: `MCP server ${server} did not start: ${message}\n` }),
  });

  try {
    const tools = await toolDefinitions(req, mcp);
    const context = [await brightsyWorkspaceContext(req), req.instructions].filter(Boolean).join('\n\n---\n\n');
    const request: BrightsyMessage = { role: 'user', content: [{ type: 'text', text: req.prompt }] };
    let messages: BrightsyMessage[] = [...req.history, request];
    const imageMessages: BrightsyMessage[] = [];
    const isOurs = (name: string) => BRIGHTSY_LOCAL_TOOL_NAMES.has(name) || mcp.info(name) !== null;

    const post = async (): Promise<Response> => {
      const body = JSON.stringify({
        stream: true,
        accountId: req.accountId,
        messages,
        tools,
        context,
        mode: req.planMode ? 'plan' : 'agent',
        ...(req.modelId ? { model: req.modelId } : {}),
      });
      let refreshed = false;
      let retried = false;
      for (;;) {
        const attempt = await http(agentPath, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body,
          signal,
        }).catch((err: Error) => err);
        if (!(attempt instanceof Error)) {
          if (attempt.status === 401 && !refreshed && deps.refreshToken) {
            refreshed = true;
            const next = await deps.refreshToken();
            if (next) {
              token = next;
              continue;
            }
          }
          if (!RETRYABLE.has(attempt.status) || retried) return attempt;
        } else if (retried || stopped()) {
          throw attempt;
        }
        retried = true;
        await new Promise((done) => setTimeout(done, 1_000));
      }
    };

    let callCount = 0;
    let produced = false;
    const usedIds = new Set<string>();
    const recent: string[] = [];

    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (stopped()) return 130;
      // Cut to three quarters, so the next rounds do not each rewrite the history.
      if (fitBrightsyMessages(messages, BRIGHTSY_REQUEST_MAX_CHARS, new Set([request])) !== messages) {
        messages = fitBrightsyMessages(messages, BRIGHTSY_REQUEST_MAX_CHARS * 0.75, new Set([request]));
      }
      const res = await post();
      if (!res.ok || !res.body) {
        emit({ type: 'error', error: await errorMessage(res) });
        return 1;
      }

      let failed = false;
      const uiIds = new Map<string, string>();
      const stream = createBrightsyStream({
        onText: (text) => {
          produced = true;
          emit({ type: 'text', text });
        },
        onRetract: (text) => emit({ type: 'text_retract', text }),
        onReasoning: (text) => emit({ type: 'thinking', text }),
        onToolCall: (call: UiCall) => {
          produced = true;
          call.uiId = `brightsy_${++callCount}`;
          uiIds.set(call.id, call.uiId);
          emit({ type: 'tool_use', id: call.uiId, name: call.name, input: parseArgs(call.arguments) ?? undefined });
        },
        onServerResult: (callId, content) => {
          const id = uiIds.get(callId);
          // "Unknown tool" for one of ours is the server declining it: we run it.
          if (id && !content.startsWith('Unknown tool:')) emit({ type: 'tool_result', id, content });
        },
        onUsage: (usage) => emit({ type: 'usage', usage }),
        onError: (message) => {
          failed = true;
          emit({ type: 'error', error: message });
        },
        onRequestId: (id) => {
          requestId = id;
        },
      });

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const consume = (final: boolean) => {
        const { frames, rest } = pullSseFrames(final && buffer.trim() ? `${buffer}\n\n` : buffer);
        buffer = rest;
        for (const frame of frames) {
          try {
            stream.onFrame(JSON.parse(frame));
          } catch {
            // A frame that is not JSON carries nothing we read.
          }
        }
      };
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        consume(false);
      }
      buffer += decoder.decode();
      consume(true);
      const { rounds, finishReason } = stream.finish();
      if (failed) return 1;

      const last = rounds.at(-1);
      const pending: UiCall[] = rounds.flatMap((r: StreamedRound) =>
        r.calls.filter((call) => {
          const answered = r.serverResults[call.id];
          if (answered != null && !answered.startsWith('Unknown tool:')) return false;
          // A name nobody has, left for us to answer, gets an error so the model goes on.
          return isOurs(call.name) || (finishReason === 'tool_calls' && r === last);
        }),
      );

      if (pending.length === 0) {
        if (!produced) {
          emit({ type: 'error', error: 'Brightsy returned an empty response.' });
          return 1;
        }
        emit({ type: 'done' });
        return 0;
      }

      const results = new Map<UiCall, string>();
      const images: string[] = [];
      for (const call of pending) {
        if (stopped()) return 130;
        call.uiId ??= `brightsy_${++callCount}`;
        const args = parseArgs(call.arguments);
        // Again with the arguments complete, in case they arrived in pieces.
        emit({ type: 'tool_use', id: call.uiId, name: call.name, input: args ?? undefined });
        let outcome: BrightsyToolOutcome;
        if (!args) {
          outcome = { content: 'The arguments were not a JSON object. Call the tool again.', isError: true };
        } else {
          const info = mcp.info(call.name);
          const verdict = await authorizeBrightsyTool(
            { name: call.name, args, ...(info ? { mcp: info } : {}) },
            {
              cwd: req.cwd,
              threadId: req.threadId,
              permissionMode: req.permissionMode,
              signal,
              rpc: req.agentRpc,
              ...(deps.permissionCall ? { call: deps.permissionCall } : {}),
            },
          );
          if (stopped()) return 130;
          if (!verdict.allowed) {
            outcome = { content: `Permission denied: ${verdict.message}`, isError: true };
          } else if (info) {
            outcome = await mcp.call(call.name, args, signal);
          } else {
            outcome = await executeBrightsyLocalTool(req.cwd, call.name, args, signal);
          }
        }
        if (stopped()) return 130;
        const content = clipForModel(outcome.content, req.cwd, call.name);
        results.set(call, content);
        images.push(...(outcome.images ?? []));
        emit({ type: 'tool_result', id: call.uiId, content, isError: outcome.isError === true });
      }

      // The same calls with the same answers, over and over, is a stuck model.
      // Waiting on a job or a turn repeats by design.
      const signature = JSON.stringify(pending.map((c) => [c.name, c.arguments, results.get(c)]));
      recent.push(pending.every((c) => /wait_for_|get_run_log/.test(c.name)) ? `wait ${round}` : signature);
      if (recent.length >= 4 && recent.slice(-4).every((s) => s === signature)) {
        emit({ type: 'error', error: 'Stopped: the model repeated the same tool call with the same result.' });
        return 1;
      }

      for (const r of rounds) {
        if (r.calls.length === 0) {
          if (r.text) messages.push({ role: 'assistant', content: r.text });
          continue;
        }
        // Keep the server's call ids unless the model has used one before.
        const ids = r.calls.map((call: UiCall) => {
          const id = usedIds.has(call.id) ? (call.uiId ?? `${call.id}_${usedIds.size}`) : call.id;
          usedIds.add(id);
          return id;
        });
        messages.push({
          role: 'assistant',
          content: r.text || null,
          tool_calls: r.calls.map((call, i) => ({
            id: ids[i]!,
            type: 'function',
            function: { name: call.name, arguments: call.arguments || '{}' },
          })),
        });
        r.calls.forEach((call, i) => {
          messages.push({
            role: 'tool',
            tool_call_id: ids[i]!,
            name: call.name,
            content: results.get(call) ?? r.serverResults[call.id] ?? 'No tool result was returned.',
            ...(r.serverTraces[call.id] != null ? { trace: r.serverTraces[call.id] } : {}),
          });
        });
      }
      if (images.length > 0) {
        const followUp: BrightsyMessage = {
          role: 'user',
          content: [
            { type: 'text', text: '[Images returned by the tool calls above]' },
            ...images.slice(-4).map((url) => ({ type: 'image_url' as const, image_url: { url } })),
          ],
        };
        messages.push(followUp);
        imageMessages.push(followUp);
        const old = imageMessages.length > IMAGE_MESSAGES_KEPT ? imageMessages.shift() : undefined;
        if (old) messages = messages.filter((m) => m !== old);
      }
    }
    emit({ type: 'error', error: `Stopped after ${MAX_ROUNDS} tool rounds.` });
    return 1;
  } catch (err) {
    if (stopped()) return 130;
    emit({ type: 'error', error: (err as Error).message });
    return 1;
  } finally {
    if (stopped() && requestId) {
      // Stop the model on Brightsy too, without holding up the exit.
      await http(`${agentPath}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ request_id: requestId, reason: 'user_cancellation' }),
        signal: AbortSignal.timeout(1_000),
      }).catch(() => undefined);
    }
    await mcp.close();
  }
}
