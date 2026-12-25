import { buildClaudeSdkQueryOptions } from '../../agents/claude-query-options.js';
import type { MirrorHarness } from '../session-files.js';
import { FAKE_ANTHROPIC_KEY } from './fake-model-server.js';
import type { Installs, Machine } from './resume-rig.js';

/**
 * A Claude turn run the way the Mac runs a local chat: through the Agent SDK
 * (`claude-runner.ts` builds its options with `buildClaudeSdkQueryOptions`),
 * which launches the CLI with `--input-format stream-json` and the SDK's own
 * flags, not as `-p <prompt>`. Same fake model server, same machine layout as `cliRunner`.
 */
export interface SdkTurnOptions {
  machine: Machine;
  serverUrl: string;
  prompt: string;
  sessionId?: string | null;
  /** The pinned CLI version to launch. */
  version: string;
  /** Replaces the fake API key: pass `{}` and a stored login to run signed in. */
  env?: Record<string, string>;
  /** Directories placed on PATH ahead of the inherited one (a stub `gh`). */
  pathPrepend?: string[];
  /** Whether to give the fake API key. Default: yes. */
  apiKey?: boolean;
  /**
   * Ask the CLI to name the session once the turn has answered (the SDK's `generateSessionTitle` with `persist`,
   * a control request), which is what makes it write an `ai-title` record against the fake model server. The
   * automatic naming a signed-in Mac gets did not fire there (it is gated by flags the account's server sends).
   */
  title?: string;
  /** Let the CLI evaluate its feature gates (see `turnFor`'s `gates`). Default: no. */
  gates?: boolean;
  /** The SDK's `enableFileCheckpointing`: the CLI writes `file-history-*` records and keeps backups. Default: no. */
  checkpoint?: boolean;
  /** After the turn answered, ask the CLI to rewind the files to this user message (the SDK's `rewindFiles`). */
  rewindTo?: string;
  /** MCP servers for the query (`MCP_STUB_SERVERS`). */
  mcpServers?: Record<string, unknown>;
}

export interface SdkTurnResult {
  sessionId: string | null;
  reply: string;
  messages: Array<Record<string, unknown>>;
  /** What `rewindFiles` answered (`{error}` when it threw), when `rewindTo` was given. */
  rewound?: unknown;
}

export async function sdkTurn(installs: Installs, harness: MirrorHarness, o: SdkTurnOptions): Promise<SdkTurnResult> {
  if (harness !== 'claude') throw new Error('the Agent SDK launches Claude only');
  const sdk = (await import('@anthropic-ai/claude-agent-sdk')) as unknown as { query: (a: { prompt: never; options: Record<string, unknown> }) => AsyncIterable<Record<string, unknown>> };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 120_000);
  const options = buildClaudeSdkQueryOptions(
    {
      cwd: o.machine.cwd,
      claudePath: installs.bin('claude', o.version),
      permissionMode: 'bypassPermissions',
      allowedTools: ['Bash', 'Read', 'Write', 'Edit'],
      sessionId: o.sessionId ?? null,
      model: null,
      systemPrompt: undefined,
      effort: 'low',
      chrome: false,
      mcpConfigFile: undefined,
    },
    o.mcpServers ?? {},
    abort,
  );
  if (o.checkpoint) options.enableFileCheckpointing = true;
  options.env = {
    PATH: [...(o.pathPrepend ?? []), process.env.PATH ?? ''].join(':'),
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    HOME: o.machine.home,
    CLAUDE_CONFIG_DIR: o.machine.claudeHome,
    ...(o.apiKey === false ? {} : { ANTHROPIC_API_KEY: FAKE_ANTHROPIC_KEY }),
    ANTHROPIC_BASE_URL: o.serverUrl,
    DISABLE_AUTOUPDATER: '1',
    ...(o.gates ? {} : { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
    ...o.env,
  };
  const messages: Array<Record<string, unknown>> = [];
  let rewound: unknown;
  try {
    // Held open past the answer, so a control request can still reach the CLI.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    async function* prompt() {
      yield { type: 'user', message: { role: 'user', content: o.prompt }, parent_tool_use_id: null, session_id: o.sessionId ?? '' };
      await held;
    }
    const query = sdk.query({ prompt: (o.title || o.rewindTo ? prompt() : o.prompt) as never, options });
    for await (const message of query) {
      messages.push(message);
      if (message.type === 'result') {
        if (o.title) await (query as unknown as { generateSessionTitle: (d: string, o: { persist: boolean }) => Promise<unknown> }).generateSessionTitle(o.title, { persist: true });
        if (o.rewindTo) {
          // A rewind that cannot be done says so by throwing: that is an answer, not a failure of the turn.
          rewound = await (query as unknown as { rewindFiles: (id: string) => Promise<unknown> }).rewindFiles(o.rewindTo).catch((e: Error) => ({ error: e.message }));
        }
        release();
      }
    }
  } finally {
    clearTimeout(timer);
  }
  const result = messages.find((m) => m.type === 'result');
  const first = messages.find((m) => typeof m.session_id === 'string');
  return { sessionId: (first?.session_id as string | undefined) ?? null, reply: typeof result?.result === 'string' ? result.result : '', messages, ...(o.rewindTo ? { rewound } : {}) };
}
