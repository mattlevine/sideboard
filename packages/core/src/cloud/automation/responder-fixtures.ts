/** A scripted model and recording tools for the responder's tests. Every value is made up. */
import { createResponderMemory } from './responder-memory.js';
import type { ResponderModel, ResponderModelReply, ResponderModelRequest } from './responder-model.js';
import type { RespondInput } from './responder.js';
import type { ResponderActionRecord, ResponderConfig, ResponderTools } from './responder-types.js';
import type { AutomationRunResult } from './types.js';

export const MODEL_KEY = 'sk-test-model-key-canary';
export const ACTION_KEY_NAME = 'BLOCK_KEY_CANARY';
export const ACTION_URL = 'https://admin.example.com/block';

export const testConfig = (over: Partial<ResponderConfig> = {}): ResponderConfig => ({
  model: 'claude-opus-5-6',
  actions: [
    {
      name: 'block_address',
      description: 'Block a public address at the firewall.',
      value: 'address',
      run: { method: 'POST', url: ACTION_URL, headers: { authorization: 'header-canary' }, body: '{"ip":"{value}"}' },
      undo: { method: 'DELETE', url: `${ACTION_URL}/{result.id}`, headers: {}, body: null },
      keyName: ACTION_KEY_NAME,
      maxPerAlert: 3,
      maxPerDay: 10,
    },
  ],
  lookups: [
    {
      name: 'account_status',
      description: 'What is known about one account.',
      value: 'account',
      run: { method: 'GET', url: 'https://admin.example.com/accounts/{value}', headers: {}, body: null },
      keyName: 'READ_KEY_CANARY',
      maxPerAlert: 2,
    },
  ],
  protected: { addresses: ['192.0.2.0/24'], accounts: ['protected-account-canary'], keys: [] },
  maxCallsPerDay: 50,
  mode: 'act',
  ...over,
});

export const testRun = (output: string, over: Partial<AutomationRunResult> = {}): AutomationRunResult => ({
  attempts: [{ status: 'ok', output }],
  notifications: [],
  quiet: false,
  counted: true,
  refused: [],
  state: null,
  ...over,
});

export interface FakeTools extends ResponderTools {
  /** `lookup:name:value` or `act:name:value`, in order. */
  calls: string[];
}

export function fakeTools(
  answer: { act?: (name: string, value: string) => Partial<ResponderActionRecord>; lookup?: (value: string) => string } = {},
): FakeTools {
  const calls: string[] = [];
  return {
    calls,
    async lookup(name, value) {
      calls.push(`lookup:${name}:${value}`);
      return { ok: true, text: answer.lookup?.(value) ?? 'active' };
    },
    async act(name, value, reason) {
      calls.push(`act:${name}:${value}`);
      return {
        id: `a${calls.length}`,
        action: name,
        value,
        reason,
        at: 1,
        state: 'done',
        detail: null,
        canUndo: true,
        ...answer.act?.(name, value),
      };
    },
  };
}

type Content = ResponderModelReply['content'][number];
let nextId = 0;
export const use = (name: string, input: unknown): Content =>
  ({ type: 'tool_use', id: `toolu_${++nextId}`, name, input }) as Content;
export const say = (text: string): Content => ({ type: 'text', text }) as Content;
export const report = (over: Record<string, unknown> = {}): Content =>
  use('report', { verdict: 'attempted', summary: 'Nothing got through.', recommendations: [], ...over });

export function reply(content: Content[], over: Partial<ResponderModelReply> = {}): ResponderModelReply {
  return {
    content,
    stop_reason: content.some((c) => c.type === 'tool_use') ? 'tool_use' : 'end_turn',
    usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    ...over,
  } as ResponderModelReply;
}

export type Step = ResponderModelReply | Error | ((request: ResponderModelRequest) => ResponderModelReply);

export interface FakeModel {
  model: ResponderModel;
  requests: ResponderModelRequest[];
}

/** Gives the steps in order, then repeats the last. */
export function scripted(...steps: Step[]): FakeModel {
  const requests: ResponderModelRequest[] = [];
  return {
    requests,
    model: async (request) => {
      requests.push(request);
      const step = steps[Math.min(requests.length, steps.length) - 1]!;
      if (step instanceof Error) throw step;
      return typeof step === 'function' ? step(request) : step;
    },
  };
}

export const testInput = (fake: FakeModel, over: Partial<RespondInput> = {}): RespondInput => ({
  run: testRun('ALERT sign-in from 203.0.113.7 succeeded for account u_1001'),
  config: testConfig(),
  apiKey: MODEL_KEY,
  tools: fakeTools(),
  memory: createResponderMemory(),
  model: fake.model,
  ...over,
});

/** The tool results in the last message of a request. */
export function results(request: ResponderModelRequest): { content: string; is_error?: boolean }[] {
  const last = request.messages.at(-1)!;
  if (!Array.isArray(last.content)) return [];
  return last.content.flatMap((b) =>
    b.type === 'tool_result' ? [{ content: String(b.content), is_error: b.is_error }] : [],
  );
}
