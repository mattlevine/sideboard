/**
 * Wire types and stream parsing for Brightsy's chat completion API
 * (`POST /api/v1beta/agent/{id}/chat/completion`).
 *
 * The request carries the caller's own tools on `tools` (OpenAI function
 * schema). The server runs its own tools inside the same response; when the
 * model calls one of ours, the response ends with `finish_reason: tool_calls`.
 * The caller runs it and posts the history back with `role: "tool"` messages.
 * The same contract `brightsy chat` uses for its `local_*` tools
 * (`@brightsy/cli` dist/local/loop.js, sse.js). The server keeps no chat state.
 */

export type BrightsyContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export type BrightsyToolCall = {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
};

export type BrightsyMessage =
  | { role: 'user'; content: BrightsyContentBlock[] }
  | { role: 'assistant'; content: string | null; tool_calls?: BrightsyToolCall[] }
  | { role: 'tool'; tool_call_id: string; name: string; content: string; trace?: unknown };

export type BrightsyToolDefinition = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type StreamedCall = { id: string; name: string; arguments: string };

/** One model turn inside a response: its text, its calls, and what the server ran. */
export type StreamedRound = {
  text: string;
  calls: StreamedCall[];
  serverResults: Record<string, string>;
  serverTraces: Record<string, unknown>;
};

export type StreamHooks = {
  onText?: (delta: string) => void;
  onRetract?: (text: string) => void;
  onReasoning?: (delta: string) => void;
  onToolCall?: (call: StreamedCall) => void;
  onServerResult?: (callId: string, content: string) => void;
  onUsage?: (usage: Record<string, unknown>) => void;
  onError?: (message: string) => void;
  onRequestId?: (requestId: string) => void;
};

/** Complete SSE `data:` payloads in `buffer`, and the unfinished rest. */
export function pullSseFrames(buffer: string): { frames: string[]; rest: string } {
  const frames: string[] = [];
  let rest = buffer.replace(/\r\n/g, '\n');
  for (;;) {
    const boundary = rest.indexOf('\n\n');
    if (boundary < 0) break;
    const event = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
      .trim();
    if (data && data !== '[DONE]') frames.push(data);
  }
  return { frames, rest };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (typeof block === 'string' ? block : String(record(block).text ?? '')))
    .join('');
}

const emptyRound = (): StreamedRound => ({ text: '', calls: [], serverResults: {}, serverTraces: {} });

/**
 * Assemble one response's frames into model rounds. A new call or new text
 * after a server tool result starts the next round.
 */
export function createBrightsyStream(hooks: StreamHooks = {}) {
  const rounds: StreamedRound[] = [];
  let current = emptyRound();
  let sawResult = false;
  let finishReason = '';
  let announced = new Set<string>();
  let reported = new Set<string>();

  const closeRound = () => {
    if (current.text || current.calls.length > 0) rounds.push(current);
    current = emptyRound();
    sawResult = false;
    // Some models number calls per round (`Read:0`), so an id can come back.
    announced = new Set();
    reported = new Set();
  };

  const addCall = (raw: Record<string, unknown>) => {
    const fn = record(raw.function);
    const id = typeof raw.id === 'string' ? raw.id : '';
    const name = String(fn.name ?? raw.name ?? '');
    const rawArgs = fn.arguments ?? raw.arguments ?? '';
    const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
    if (!id && !name && !args) return;
    let call = id ? current.calls.find((c) => c.id === id) : current.calls.at(-1);
    if (!call) {
      call = { id: id || `call_${current.calls.length}`, name, arguments: args };
      current.calls.push(call);
    } else {
      if (name) call.name = name;
      // Either the whole arguments again, or the next piece of them.
      if (args) {
        const whole = !call.arguments || args.startsWith(call.arguments);
        call.arguments = whole ? args : call.arguments + args;
      }
    }
    if (call.name && !announced.has(call.id)) {
      announced.add(call.id);
      hooks.onToolCall?.(call);
    }
  };

  const serverResult = (id: string, content: string, append: boolean) => {
    current.serverResults[id] = append ? (current.serverResults[id] ?? '') + content : content;
    sawResult = true;
    if (!reported.has(id) && current.serverResults[id]) {
      reported.add(id);
      hooks.onServerResult?.(id, current.serverResults[id]!);
    }
  };

  const onFrame = (frame: unknown) => {
    const json = record(frame);
    if (json.error) {
      const error = record(json.error);
      hooks.onError?.(String(error.message ?? json.error));
    }
    if (typeof json.requestId === 'string') hooks.onRequestId?.(json.requestId);
    if (json.usage) hooks.onUsage?.(record(json.usage));
    const choice = record(Array.isArray(json.choices) ? json.choices[0] : undefined);
    const delta = record(choice.delta);
    const finish = choice.finish_reason ?? delta.finish_reason;
    if (typeof finish === 'string' && finish) finishReason = finish;
    if (typeof delta.reasoning === 'string' && delta.reasoning) hooks.onReasoning?.(delta.reasoning);

    const toolResult = record(json.toolResultDelta);
    if (toolResult.toolCallId) {
      const id = String(toolResult.toolCallId);
      const result = toolResult.result;
      if (toolResult.trace != null) current.serverTraces[id] = toolResult.trace;
      serverResult(id, typeof result === 'string' ? result : JSON.stringify(result ?? ''), false);
    }
    if (Array.isArray(delta.tool_calls)) {
      if (sawResult && current.calls.length > 0) closeRound();
      for (const call of delta.tool_calls) addCall(record(call));
    }
    if (typeof delta.tool_call_id === 'string' && delta.tool_call_id) {
      const id = delta.tool_call_id;
      if (delta.trace != null) current.serverTraces[id] = delta.trace;
      const text = textOf(delta.content);
      if (text) serverResult(id, text, true);
    } else {
      if (typeof delta.retract_text === 'string' && delta.retract_text) {
        const at = current.text.lastIndexOf(delta.retract_text);
        if (at >= 0) {
          current.text = current.text.slice(0, at) + current.text.slice(at + delta.retract_text.length);
          hooks.onRetract?.(delta.retract_text);
        }
      }
      const text = textOf(delta.content);
      if (text) {
        if (sawResult && current.calls.length > 0) closeRound();
        current.text += text;
        hooks.onText?.(text);
      }
    }
  };

  return {
    onFrame,
    finish(): { rounds: StreamedRound[]; finishReason: string } {
      closeRound();
      return { rounds, finishReason };
    },
  };
}
