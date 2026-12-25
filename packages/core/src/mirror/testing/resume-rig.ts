import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedClaudeTurn, isolatedCodexTurn } from '../../agents/isolated-turn.js';
import type { TurnCommand } from '../../agents/types.js';
import type { Thread } from '../../types/thread.js';
import { RESUME_CLAUDE_VERSIONS, RESUME_CODEX_VERSIONS } from '../resume-versions.js';
import type { TurnRun, TurnRunner } from '../resume-fallback.js';
import { listSessionFiles, sessionRoot, type MirrorHarness } from '../session-files.js';
import type { SessionSide } from '../session-adopt.js';
import { FAKE_ANTHROPIC_KEY, FAKE_OPENAI_KEY } from './fake-model-server.js';

/**
 * What the session-resume test needs to run the real CLIs against the fake
 * model server: where the versioned installs are (`scripts/install-resume-clis.sh`),
 * a scratch "machine" per checkout (its own HOME, config directories and
 * working folder), and a turn built by the same functions a cloud workspace
 * uses (`isolated-turn.ts`).
 */

// Not SIDEBOARD_-prefixed: test-setup.ts deletes every SIDEBOARD_* variable before a test file loads.
export const RESUME_CLIS_ENV = 'RESUME_CLIS_DIR';
export const REQUIRE_ENV = 'REQUIRE_RESUME_TEST';

export interface Installs {
  dir: string;
  bin(harness: MirrorHarness, version: string): string;
}

/** The installs, or why the test cannot run (and whether that is a failure: CI with the test required). */
export function locateInstalls(env: NodeJS.ProcessEnv = process.env): { installs: Installs | null; problem: string | null; mustRun: boolean } {
  const mustRun = env.CI === 'true' && env[REQUIRE_ENV] === '1';
  const dir = env[RESUME_CLIS_ENV]?.trim();
  if (!dir) {
    return { installs: null, problem: `${RESUME_CLIS_ENV} is not set; run scripts/install-resume-clis.sh and point it at the folder`, mustRun };
  }
  const installs: Installs = { dir, bin: (harness, version) => join(dir, `${harness}-${version}`, 'bin', harness) };
  const missing = [
    ...RESUME_CLAUDE_VERSIONS.map((v) => installs.bin('claude', v)),
    ...RESUME_CODEX_VERSIONS.map((v) => installs.bin('codex', v)),
  ].filter((bin) => !existsSync(bin));
  return missing.length
    ? { installs: null, problem: `missing installs under ${dir}: ${missing.join(', ')}`, mustRun }
    : { installs, problem: null, mustRun };
}

/** One computer's worth of state: a home, both CLIs' config directories, and the folder a chat works in. */
export interface Machine {
  name: string;
  home: string;
  claudeHome: string;
  codexHome: string;
  cwd: string;
}

/** Folders are named differently on each machine, which is what makes Claude's directory name differ. */
export async function makeMachine(name: string, base?: string): Promise<Machine> {
  const root = await realpath(base ?? (await mkdtemp(join(tmpdir(), 'sb-resume-'))));
  const machine: Machine = {
    name,
    home: join(root, name, 'home'),
    claudeHome: join(root, name, 'home', '.claude'),
    codexHome: join(root, name, 'home', '.codex'),
    cwd: join(root, name, `checkout for ${name}`),
  };
  await Promise.all([machine.claudeHome, machine.codexHome, machine.cwd].map((d) => mkdir(d, { recursive: true })));
  return machine;
}

export function threadOf(harness: MirrorHarness, machine: Machine, sessionId: string | null): Thread {
  return {
    id: 'chat-1',
    agent: harness,
    worktreePath: machine.cwd,
    repoPath: machine.cwd,
    sessionId,
    model: null,
    effort: 'low',
    fast: false,
    planMode: false,
    autonomy: 'default',
    sourceType: 'branch',
    messages: [],
  } as unknown as Thread;
}

/** The stub MCP server the turn can call (`mcp-stub.cjs`), as `--mcp-config` or the SDK's `mcpServers` takes it. */
export const MCP_STUB_SERVERS = { stub: { type: 'stdio', command: 'node', args: [fileURLToPath(new URL('./mcp-stub.cjs', import.meta.url))] } };
const MCP_STUB_CONFIG = { mcpServers: MCP_STUB_SERVERS };

/** The turn a cloud workspace would run, with the fake model server as its API. */
export function turnFor(o: {
  harness: MirrorHarness;
  machine: Machine;
  serverUrl: string;
  prompt: string;
  sessionId?: string | null;
  seed?: string | null;
  /**
   * Let the CLI evaluate its feature gates (`featureGates` in `feature-gates.ts`): the rig otherwise sets
   * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which keeps a gate-controlled record (`data-flow-records`) from
   * being written, as it is for every real run (the cloud's launch does not set it).
   */
  gates?: boolean;
  /** Turn file checkpointing on as the SDK's `enableFileCheckpointing` does (the source of `file-history-*` records). */
  checkpoint?: boolean;
  /** Give the turn the stub MCP server (`mcp-stub.cjs`), whose tool a prompt asks for with `FAKE-MCP: ping`. */
  mcpStub?: boolean;
}): TurnCommand {
  const thread = threadOf(o.harness, o.machine, o.sessionId ?? null);
  const launch = { mcpArgs: o.mcpStub ? ['--mcp-config', JSON.stringify(MCP_STUB_CONFIG)] : [], mcpNames: o.mcpStub ? ['stub'] : [], env: {}, writableRoots: [] };
  const input = { prompt: o.prompt, ...(o.seed ? { cachedPrefix: o.seed } : {}) };
  if (o.harness === 'claude') {
    const turn = isolatedClaudeTurn(thread, input, launch);
    return {
      ...turn,
      env: {
        ...turn.env,
        HOME: o.machine.home,
        CLAUDE_CONFIG_DIR: o.machine.claudeHome,
        ANTHROPIC_API_KEY: FAKE_ANTHROPIC_KEY,
        ANTHROPIC_BASE_URL: o.serverUrl,
        DISABLE_AUTOUPDATER: '1',
        ...(o.gates ? {} : { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }),
        ...(o.checkpoint ? { CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1' } : {}),
      },
    };
  }
  const turn = isolatedCodexTurn(thread, input, launch);
  return {
    ...turn,
    // Codex reads no base URL from its environment: it is a config override, before the subcommand.
    args: ['-c', `openai_base_url=${JSON.stringify(`${o.serverUrl}/v1`)}`, ...turn.args],
    env: { ...turn.env, HOME: o.machine.home, CODEX_HOME: o.machine.codexHome, CODEX_API_KEY: FAKE_OPENAI_KEY },
  };
}

/**
 * Runs a turn's command with the installed CLI of `version`. Nothing is
 * inherited from this process but PATH (the CLIs are Node scripts), and
 * anything not on loopback is sent to a proxy that is not there, so a
 * stray request cannot reach the internet.
 */
export function cliRunner(installs: Installs, harness: MirrorHarness, version: string): TurnRunner {
  return (turn) =>
    new Promise<TurnRun>((resolve, reject) => {
      const child = spawn(installs.bin(harness, version), turn.args, {
        cwd: turn.cwd,
        env: {
          PATH: process.env.PATH ?? '',
          HTTPS_PROXY: 'http://127.0.0.1:9',
          HTTP_PROXY: 'http://127.0.0.1:9',
          NO_PROXY: '127.0.0.1,localhost',
          ...turn.env,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
      child.on('error', reject);
      child.on('close', (exitCode) => {
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr });
      });
      child.stdin.end(turn.stdin ?? '');
    });
}

/** What `machine` holds of session `id`, in the form the sender and receiver take. */
export async function sideOf(harness: MirrorHarness, machine: Machine, id: string): Promise<SessionSide> {
  const home = harness === 'claude' ? machine.claudeHome : machine.codexHome;
  return { root: await sessionRoot(harness, home, machine.cwd), files: await listSessionFiles(harness, home, machine.cwd, id) };
}

/** The agent's reply text in a run's output. */
export function replyText(harness: MirrorHarness, stdout: string): string {
  const texts: string[] = [];
  for (const line of stdout.split('\n')) {
    try {
      const e = JSON.parse(line) as { type?: string; result?: unknown; item?: { type?: string; text?: unknown } };
      if (harness === 'claude' && e.type === 'result' && typeof e.result === 'string') texts.push(e.result);
      if (harness === 'codex' && e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') texts.push(e.item.text);
    } catch {
      /* not an event */
    }
  }
  return texts.join('\n');
}
