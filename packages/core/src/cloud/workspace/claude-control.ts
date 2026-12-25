import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { AgentProcess } from './agent-spawner.js';

/**
 * Claude's permission channel for a cloud turn
 * (docs/system/self-hosted-cloud.md §26.1, F2): the same `canUseTool` requests
 * the Mac's SDK gets, over `--input-format stream-json` and
 * `--permission-prompt-tool stdio`. It carries why Claude asks (an ask rule, a
 * safety check), which a permission MCP tool does not, so full autonomy asks
 * here exactly where it asks on the Mac. The control lines are answered here;
 * everything else reaches the turn's reader unchanged.
 */

export type CanUseTool = {
  toolName: string;
  input: Record<string, unknown>;
  toolUseId: string;
  /** The model's own input for this call; the CLI strips some of it from `input` (a plan). */
  modelInput: Record<string, unknown>;
  suggestions?: unknown;
  blockedPath?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  displayName?: string | undefined;
  decisionReason?: string | undefined;
  decisionReasonType?: string | undefined;
  suppressAlwaysAllowRule?: boolean;
  defaultToNo?: boolean;
  requiresUserInteraction?: boolean;
};

export type CanUseToolReply = { behavior: 'allow'; updatedInput: Record<string, unknown>; updatedPermissions?: unknown[] } | { behavior: 'deny'; message: string };

const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** The process as the turn reads it: its own output without the control lines. */
export function withClaudeControl(proc: AgentProcess, prompt: string, canUseTool: (request: CanUseTool, signal: AbortSignal) => Promise<CanUseToolReply>): AgentProcess {
  const stdout = new PassThrough();
  const pending = new Map<string, AbortController>();
  const calls = new Map<string, Record<string, unknown>>();
  const write = (message: unknown) => proc.write?.(`${JSON.stringify(message)}\n`);
  const reply = (requestId: string, response: Record<string, unknown>) => write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });

  const onRequest = (requestId: string, request: Record<string, unknown>) => {
    if (request.subtype !== 'can_use_tool') {
      write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'not supported in a cloud workspace' } });
      return;
    }
    const abort = new AbortController();
    pending.set(requestId, abort);
    const toolUseId = str(request.tool_use_id) ?? '';
    const input = record(request.input);
    void canUseTool(
      {
        toolName: str(request.tool_name) ?? '',
        input,
        toolUseId,
        modelInput: calls.get(toolUseId) ?? input,
        suggestions: request.permission_suggestions,
        blockedPath: str(request.blocked_path),
        title: str(request.title),
        description: str(request.description),
        displayName: str(request.display_name),
        decisionReason: str(request.decision_reason),
        decisionReasonType: str(request.decision_reason_type),
        suppressAlwaysAllowRule: request.suppress_always_allow_rule === true,
        defaultToNo: request.default_to_no === true,
        requiresUserInteraction: request.requires_user_interaction === true,
      },
      abort.signal,
    )
      .catch((err: unknown): CanUseToolReply => ({ behavior: 'deny', message: (err as Error).message || 'Sideboard could not ask for permission.' }))
      .then((answer) => {
        if (pending.delete(requestId)) reply(requestId, answer);
      });
  };

  /** True when the line was the channel's own. */
  const handle = (line: string): boolean => {
    // The cheap test first: almost every line is output.
    if (!line.includes('"control_') && !line.includes('"tool_use"') && !line.includes('"result"')) return false;
    let message: Record<string, unknown>;
    try {
      message = record(JSON.parse(line));
    } catch {
      return false;
    }
    if (message.type === 'control_request') {
      onRequest(String(message.request_id ?? ''), record(message.request));
      return true;
    }
    if (message.type === 'control_cancel_request') {
      const id = String(message.request_id ?? '');
      pending.get(id)?.abort();
      pending.delete(id);
      return true;
    }
    if (message.type === 'control_response') return true;
    if (message.type === 'assistant') {
      const content = record(message.message).content;
      for (const block of Array.isArray(content) ? content : []) {
        const b = record(block);
        if (b.type === 'tool_use' && typeof b.id === 'string') calls.set(b.id, record(b.input));
      }
    }
    // As the SDK does: the first result ends the input, and the CLI exits once its background work is done.
    if (message.type === 'result') proc.endInput?.();
    return false;
  };

  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (!handle(line)) stdout.write(`${line}\n`);
  });
  lines.on('close', () => stdout.end());
  void proc.exit.then(() => {
    for (const abort of pending.values()) abort.abort();
    pending.clear();
  });
  write({ type: 'user', message: { role: 'user', content: prompt } });
  return { ...proc, stdout };
}
