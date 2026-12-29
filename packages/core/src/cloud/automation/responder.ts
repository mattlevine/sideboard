/**
 * The responder: a bounded Messages API tool loop over one run that was not quiet. The
 * model can call the configured lookups and actions and `report`, nothing else, and every
 * one of them goes through `ResponderTools`, which does its own checks. See
 * docs/system/cloud-automations-responder.md.
 */
import { randomBytes } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk-responder';
import type { AutomationRunResult } from './types.js';
import type { ResponderActionRecord, ResponderConfig, ResponderTools } from './responder-types.js';
import { outputHash, type JudgedOutput, type ResponderFailure, type ResponderMemory } from './responder-memory.js';
import { anthropicResponderModel, modelSettings, type ResponderModel, type ResponderModelRequest } from './responder-model.js';
import {
  cut, redact, REPORT_TOOL, RESPONDER_SYSTEM, responderToolset, runMessage, untrustedTag, type ResponderToolset,
} from './responder-prompt.js';
import { buildReport, cleanRecord, parseModelReport, plainText } from './responder-report.js';

export type ResponderOutcome =
  /** A quiet run: no model was asked. */
  | { kind: 'quiet' }
  /** `repeat`: this output was judged before, and nothing was done this time. */
  | (JudgedOutput & { repeat: boolean });

export interface ResponderLimits {
  /** Model calls for one run. */
  turns: number;
  /** Input and output tokens over those calls; no call starts past it. */
  tokens: number;
  ms: number;
  /** Lookups and actions together. */
  toolCalls: number;
}

export const RESPONDER_LIMITS: ResponderLimits = { turns: 10, tokens: 600_000, ms: 5 * 60_000, toolCalls: 30 };

export interface RespondInput {
  run: AutomationRunResult;
  config: ResponderConfig;
  /** The model key. It goes to the API client and nowhere else. */
  apiKey: string | null;
  /** One per run: the host's checks remember what this run looked up. */
  tools: ResponderTools;
  memory: ResponderMemory;
  /** Tests and the eval pass their own. */
  model?: ResponderModel;
  now?: () => number;
  limits?: Partial<ResponderLimits>;
  /** The person stopped it: no further model call, lookup or action starts, and a model call that is going is dropped. */
  signal?: AbortSignal;
}

type Block = Anthropic.Beta.Messages.BetaContentBlockParam;
type ToolUse = Anthropic.Beta.Messages.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

const MAX_OUTPUT_TOKENS = 16_000;
const LOOKUP_CHARS = 12_000;
const MINUTE = 60_000;
/**
 * How long the same output waits after its first, second, … failure that another try
 * might not repeat. The first is free, so a passing error is retried at the next run.
 */
const BACKOFF = [0, 15 * MINUTE, 60 * MINUTE, 4 * 60 * MINUTE, 24 * 60 * MINUTE];

/**
 * `never`: judging the same output again would spend calls to fail the same way.
 * `later`: it might work another time. `free`: no model call was the cause.
 */
type Again = 'never' | 'later' | 'free';
type Judgement = { judged: JudgedOutput; again: Again };

/**
 * Judge one run and act on it. Never throws: a failure is a `no-response` outcome, which
 * carries whatever was already done. The caller sends its alert for any outcome but
 * `quiet`, whatever the report says; nothing here can suppress it.
 */
export async function respondToRun(input: RespondInput): Promise<ResponderOutcome> {
  if (input.run.quiet) return { kind: 'quiet' };
  const actions: ResponderActionRecord[] = [];
  try {
    const now = input.now ?? Date.now;
    const hash = outputHash(input.run, input.config);
    const before = await input.memory.recall(hash);
    if (before && (!before.retry || now() < before.retry.at)) return { ...before.judged, repeat: true };
    const { judged, again } = await judge(input, actions).catch((error): Judgement => ({
      judged: { kind: 'no-response', reason: 'model', detail: describe(error, input.apiKey), actions },
      again: 'later',
    }));
    // After an action that happened, or may have, the same output must not act twice.
    const acted = actions.some((a) => a.state === 'done' || a.state === 'asking' || a.state === 'failed');
    if (acted || again === 'never') {
      await input.memory.remember(hash, judged).catch(() => {});
    } else if (again === 'later') {
      const failures = (before?.retry?.failures ?? 0) + 1;
      const wait = BACKOFF[Math.min(failures, BACKOFF.length) - 1]!;
      await input.memory.remember(hash, judged, { failures, at: now() + wait }).catch(() => {});
    }
    return { ...judged, repeat: false };
  } catch (error) {
    return { kind: 'no-response', reason: 'model', detail: describe(error, input.apiKey), actions, repeat: false };
  }
}

async function judge(input: RespondInput, actions: ResponderActionRecord[]): Promise<Judgement> {
  const { run, config, apiKey, memory } = input;
  const now = input.now ?? Date.now;
  const limits = { ...RESPONDER_LIMITS, ...input.limits };
  const failed = (reason: ResponderFailure, detail: string, again: Again): Judgement => ({
    judged: { kind: 'no-response', reason, detail, actions: [...actions] },
    again,
  });

  if (!apiKey) return failed('key', 'There is no model key.', 'free');
  const toolset = responderToolset(config);
  if (!toolset) {
    return failed('config', 'Two lookups or actions share a name, or a name has characters a model cannot call.', 'free');
  }
  const model = input.model ?? anthropicResponderModel(apiKey);

  const wrap = untrustedTag();
  const first = runMessage(run, config.mode, wrap, apiKey);
  const messages: ResponderModelRequest['messages'] = [{ role: 'user', content: first.text }];
  const clock = new AbortController();
  const timer = setTimeout(() => clock.abort(), limits.ms);
  const stop = () => clock.abort();
  if (input.signal?.aborted) stop();
  else input.signal?.addEventListener('abort', stop, { once: true });
  // A stop from outside is not a time limit, and nothing is remembered of it unless it had acted.
  const ended = (): Judgement =>
    input.signal?.aborted ? failed('stopped', 'It was stopped.', 'free') : failed('time', 'The time limit was reached.', 'later');
  const started = Date.now();
  // Set when the model is given less than the whole of the output or of a lookup.
  const read = { leftOut: first.truncated };
  const runTool = toolRunner({ input, toolset, actions, read, wrap, now, limits, signal: clock.signal });
  let tokens = 0;

  try {
    for (let turn = 1; turn <= limits.turns; turn++) {
      if (clock.signal.aborted) return ended();
      if (tokens >= limits.tokens) return failed('limit', 'The token limit was reached.', 'never');
      const taken = now();
      if (!(await memory.takeCall(config.maxCallsPerDay, taken))) {
        return failed('cap', `The limit of ${config.maxCallsPerDay} model calls a day is used up.`, 'free');
      }
      let reply;
      try {
        const request: ResponderModelRequest = {
          model: config.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: RESPONDER_SYSTEM,
          tools: toolset.tools,
          messages: [...messages],
          cache_control: { type: 'ephemeral' },
          ...modelSettings(config.model),
        };
        const timeoutMs = Math.max(1, limits.ms - (Date.now() - started));
        reply = await within(model(request, { signal: clock.signal, timeoutMs }), clock.signal);
      } catch (error) {
        if (clock.signal.aborted) return ended();
        const refusedKey = error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError;
        const slow = error instanceof Anthropic.APIConnectionTimeoutError;
        // Nothing was judged and nothing billed, so a wrong key leaves the day's calls for the right one.
        if (refusedKey) await memory.returnCall(taken).catch(() => {});
        // Any API error may pass: an outage, a rate limit, a key or an account put right.
        return failed(refusedKey ? 'key' : slow ? 'time' : 'model', describe(error, apiKey), 'later');
      }
      const u = reply.usage;
      tokens += u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + u.output_tokens;

      const stop = reply.stop_reason;
      if (stop === 'refusal') return failed('declined', 'The model declined to answer.', 'never');
      if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') {
        return failed('limit', 'The model ran out of room before it finished.', 'never');
      }
      // Discarded whole, tool calls included; the same request is sent again.
      if (stop === 'schema_enforcement_failed') continue;
      if (stop !== 'tool_use' && stop !== 'end_turn' && stop !== 'stop_sequence') {
        return failed('model', `The model stopped early (${String(stop)}).`, 'later');
      }

      const calls = stop === 'tool_use' ? reply.content.filter((b): b is ToolUse => b.type === 'tool_use') : [];
      // Thinking and fallback blocks go back exactly as they came.
      if (reply.content.length) messages.push({ role: 'assistant', content: reply.content as Block[] });
      if (!calls.length) {
        messages.push({ role: 'user', content: `Give your answer by calling the ${REPORT_TOOL} tool.` });
        continue;
      }

      const results: ToolResult[] = [];
      const others = calls.filter((c) => c.name !== REPORT_TOOL);
      for (const call of others) results.push(await runTool(call));
      for (const call of calls.filter((c) => c.name === REPORT_TOOL)) {
        // A report written beside an action has not seen how it went.
        if (others.length && turn < limits.turns) {
          results.push(toolError(call, `Call ${REPORT_TOOL} again in a turn of its own, after reading these results.`));
          continue;
        }
        const report = parseModelReport(call.input);
        if (report) return { judged: { kind: 'report', report: buildReport(report, actions, read.leftOut) }, again: 'never' };
        results.push(toolError(call, 'That report did not match the schema: verdict, summary, recommendations.'));
      }
      messages.push({
        role: 'user',
        content: turn === limits.turns - 1
          ? [...results, { type: 'text', text: `This is your last turn. Call ${REPORT_TOOL} now.` }]
          : results,
      });
    }
    return failed('limit', 'The model gave no usable report within its turns.', 'never');
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', stop);
  }
}

function toolError(call: ToolUse, content: string): ToolResult {
  return { type: 'tool_result', tool_use_id: call.id, content, is_error: true };
}

/** Runs one lookup or action call. A name that was not configured reaches nothing. */
function toolRunner(context: {
  input: RespondInput;
  toolset: ResponderToolset;
  actions: ResponderActionRecord[];
  read: { leftOut: boolean };
  wrap: (text: string) => string;
  now: () => number;
  limits: ResponderLimits;
  signal: AbortSignal;
}): (call: ToolUse) => Promise<ToolResult> {
  const { input, toolset, actions, read, wrap, now, limits, signal } = context;
  const { tools, apiKey } = input;
  /** Each call made: for one that was refused, how many lookups had answered by then; else null. */
  const asked = new Map<string, number | null>();
  let answered = 0;
  const used = new Map<string, number>();
  let total = 0;
  // Different for each run, so two runs' unconfirmed records cannot share an id.
  const stamp = randomBytes(4).toString('hex');

  return async (call) => {
    const known = toolset.kinds.get(call.name);
    if (!known) return toolError(call, 'There is no such tool.');
    const args = (call.input ?? {}) as { value?: unknown; reason?: unknown };
    const value = typeof args.value === 'string' ? args.value.trim() : '';
    if (!value || value.length > 512) return toolError(call, 'Give one value.');
    if (signal.aborted) return toolError(call, 'The time limit was reached. Nothing was sent.');
    const once = `${call.name}\n${value}`;
    // The host decides a refused one again once a lookup has answered: it may have found the value since.
    const refusedAt = asked.get(once);
    if (refusedAt !== undefined && (refusedAt === null || answered <= refusedAt)) {
      return toolError(call, 'Already called with this value. Nothing was sent again.');
    }
    const count = used.get(call.name) ?? 0;
    if (total >= limits.toolCalls) return toolError(call, 'No more tool calls for this alert. Nothing was sent.');
    // An action over its cap is the host's to hold for the person; a lookup just stops.
    if (known.kind === 'lookup' && count >= known.maxPerAlert) {
      return toolError(call, 'No more of this lookup for this alert. Nothing was sent.');
    }
    asked.set(once, null);
    used.set(call.name, count + 1);
    total += 1;

    if (known.kind === 'lookup') {
      try {
        const found = await within(tools.lookup(call.name, value), signal);
        if (found.ok) answered += 1;
        else asked.set(once, answered);
        const text = redact(found.text, apiKey);
        if (text.length > LOOKUP_CHARS) read.leftOut = true;
        return {
          type: 'tool_result',
          tool_use_id: call.id,
          content: wrap(cut(text, LOOKUP_CHARS)),
          is_error: !found.ok,
        };
      } catch {
        return toolError(call, 'The lookup failed.');
      }
    }

    const reason = plainText(redact(typeof args.reason === 'string' ? args.reason : '', apiKey), 300);
    let record: ResponderActionRecord;
    try {
      const answer = await within(tools.act(call.name, value, reason), signal);
      record = { ...answer, detail: answer.detail === null ? null : redact(answer.detail, apiKey) };
    } catch {
      record = {
        id: `unconfirmed-${stamp}-${actions.length + 1}`,
        action: call.name,
        value,
        reason,
        at: now(),
        state: 'failed',
        detail: 'No answer came back, so it may or may not have happened.',
        canUndo: false,
      };
    }
    record = cleanRecord(record);
    if (record.state === 'refused') asked.set(once, answered);
    actions.push(record);
    const detail = record.detail ? `\n${wrap(record.detail)}` : '';
    return {
      type: 'tool_result',
      tool_use_id: call.id,
      content: `state: ${record.state}${detail}`,
      is_error: record.state === 'refused' || record.state === 'failed',
    };
  };
}

/** The promise, or a rejection when the run's time is up. */
function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const late = () => reject(new Error('The time limit was reached.'));
    if (signal.aborted) late();
    else signal.addEventListener('abort', late, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', late));
  });
}

function describe(error: unknown, apiKey: string | null): string {
  const text = error instanceof Anthropic.APIError
    ? `API error ${error.status ?? ''}: ${error.message}`
    : error instanceof Error ? error.message : String(error);
  return plainText(redact(text, apiKey), 300);
}
