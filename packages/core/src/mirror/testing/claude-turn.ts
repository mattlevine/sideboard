import { createHash } from 'node:crypto';
import { sessionIdFromOutput } from '../resume-fallback.js';
import type { FakeModelServer, RecordedRequest } from './fake-model-server.js';
import { cliRunner, MCP_STUB_SERVERS, replyText, turnFor, type Installs, type Machine } from './resume-rig.js';
import { sdkTurn } from './sdk-turn.js';

/** One Claude turn the way the cloud (`-p`) or the Mac (the Agent SDK) runs it, against the fake model server. */
export interface ClaudeTurnOptions {
  launch: 'cli' | 'sdk';
  /** The machine's stored login (no API key) rather than the fake API key. */
  login: boolean;
  prompt: string;
  sessionId?: string | null;
  /** Let the CLI read its feature gates (`feature-gates.ts`): what makes it write `data-flow-*`. */
  gates?: boolean;
  /** File checkpointing on: what makes it write `file-history-*`. */
  checkpoint?: boolean;
  /** The stub MCP server is available (a prompt asks for its tool with `FAKE-MCP: ping`). */
  mcp?: boolean;
  /** SDK only: rewind the files to this user message once the turn answered. */
  rewindTo?: string;
}

export async function claudeTurn(rig: { cli: Installs; server: FakeModelServer }, version: string, m: Machine, o: ClaudeTurnOptions): Promise<{ sessionId: string; reply: string; rewound?: unknown }> {
  rig.server.reset();
  if (o.launch === 'sdk') {
    const r = await sdkTurn(rig.cli, 'claude', {
      machine: m,
      serverUrl: rig.server.url,
      prompt: o.prompt,
      sessionId: o.sessionId ?? null,
      version,
      apiKey: !o.login,
      ...(o.gates ? { gates: true } : {}),
      ...(o.checkpoint ? { checkpoint: true } : {}),
      ...(o.mcp ? { mcpServers: MCP_STUB_SERVERS } : {}),
      ...(o.rewindTo ? { rewindTo: o.rewindTo } : {}),
    });
    if (!r.sessionId) throw new Error(`sdk ${version}: no session`);
    return { sessionId: r.sessionId, reply: r.reply, ...(o.rewindTo ? { rewound: r.rewound } : {}) };
  }
  if (o.rewindTo) throw new Error('only the SDK can rewind');
  const command = turnFor({ harness: 'claude', machine: m, serverUrl: rig.server.url, prompt: o.prompt, sessionId: o.sessionId ?? null, ...(o.gates ? { gates: true } : {}), ...(o.checkpoint ? { checkpoint: true } : {}), ...(o.mcp ? { mcpStub: true } : {}) });
  if (o.login) delete command.env!.ANTHROPIC_API_KEY;
  const run = await cliRunner(rig.cli, 'claude', version)(command);
  if (run.exitCode !== 0) throw new Error(`claude ${version}: ${run.stderr.slice(-400)}`);
  return { sessionId: sessionIdFromOutput('claude', run.stdout)!, reply: replyText('claude', run.stdout) };
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 12);

/** Ids, times, temp folder names and the per-machine device id: what differs between two runs of the same turn. */
const steady = (text: string) =>
  text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'UUID')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TS')
    .replace(/sb-resume-[A-Za-z0-9]+/g, 'TMP')
    .replace(/(msg|toolu|req)_[A-Za-z0-9]+/g, '$1_X')
    .replace(/\d{10,}/g, 'N')
    .replace(/"cch=[0-9a-f]+/g, 'cch');

/**
 * What the first model request of a turn says about how the run was set up, with what differs between any two runs
 * taken out: the headers, the tools it offered, the system prompt, the conversation, and the rest of the body (not its
 * `metadata`, which holds a random device id). Two resumes with the same fingerprint were set up the same way.
 */
export function requestFingerprint(server: FakeModelServer): { requests: number; headers: string; tools: string; system: string; turns: string; body: string } {
  const requests = server.modelRequests();
  const first: RecordedRequest = requests[0]!;
  const body = first.body as { tools?: Array<{ name: string }>; system?: unknown; metadata?: unknown };
  const volatile = new Set(['content-length', 'x-stainless-retry-count', 'x-stainless-timeout']);
  return {
    requests: requests.length,
    headers: digest(steady(JSON.stringify(Object.entries(first.headers).filter(([name]) => !volatile.has(name)).sort()))),
    tools: digest(JSON.stringify((body.tools ?? []).map((t) => t.name))),
    system: digest(steady(JSON.stringify(body.system))),
    turns: digest(JSON.stringify(first.turns)),
    // In full, not hashed: a mismatch then prints which lines of the request differ.
    body: steady(JSON.stringify({ ...body, metadata: undefined }, null, 2)),
  };
}

/** What a resume sent, joined: for "did this text reach the model". */
export const sentToModel = (server: FakeModelServer): string => server.modelRequests().map((r) => r.raw).join('\n');

/** The types of the lines of a session file, in order. */
export const lineTypes = (text: string): string[] => text.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { type: string }).type);
