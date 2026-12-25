import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { getAdapter } from '../../agents/index.js';
import { applyPromptCacheTtlEnv } from '../../agents/spawn.js';
import { collectAgentTurn, type AgentTurnOutcome, type SpawnTurnHandle } from '../../agents/stream-turn.js';
import type { AgentTurnInput } from '../../agents/turn-input.js';
import type { AgentEvent, Thread } from '../../types/thread.js';
import type { AgentProcess, AgentSpawner } from './agent-spawner.js';
import { cloudHarnessRefusal, type CloudHarnessId } from '../harnesses.js';
import { harnessEnv, type HarnessCommand } from './harness-launch.js';
import { harnessMcp } from './harness-mcp.js';
import type { LaunchTools, TurnTools } from './turn-tools.js';
import type { LaunchEnvResponse, WorkspaceBoot } from './wire.js';

/**
 * A cloud turn's harness process (docs/system/self-hosted-cloud.md §26.1): the
 * launch env is fetched from the cloud host per launch, the command line comes
 * from core's adapter, the process runs as uid `agent` through the spawner,
 * and its output is read by the same code as a local turn's.
 */

export type CloudSpawnDeps = {
  boot: WorkspaceBoot;
  checkoutDir: string;
  spawner: AgentSpawner;
  /** Base env for agent processes (PATH, HOME); never a credential. */
  baseEnv: Record<string, string>;
  /** The harnesses that may run here; the shipped ones when unset (harnesses.ts). */
  enabled?: ReadonlySet<CloudHarnessId> | undefined;
  /** Tests and the image's test hook: run this instead, and keep each output line as agent text. */
  harness?: HarnessCommand | undefined;
  /** Resolves once the checkout exists. */
  checkoutReady(): Promise<void>;
  launchEnv(chatId: string): Promise<LaunchEnvResponse>;
  /** S4: what makes the harness trust the egress proxy for GitHub; empty where none intercepts it. */
  githubTrust(): Promise<Record<string, string>>;
  launched(chatId: string, launchId: string): void;
  launchEnded(launchId: string): void;
  /** The workspace host is stopping: nothing this turn does is written any more. */
  dead(): boolean;
};

/** After the process exits, how long its pipes may stay open (a child it left behind). */
const DRAIN_MS = 2_000;

/** A turn of a stopping host never settles: the next boot marks it stopped. */
const NEVER = new Promise<AgentTurnOutcome>(() => {});

const textLine = (line: string): AgentEvent => ({ type: 'stdout', data: `${line}\n` });

const drained = (stream: Readable) => new Promise<void>((resolve) => void stream.once('end', resolve).once('close', resolve).once('error', () => resolve()));

export async function spawnCloudTurn(
  deps: CloudSpawnDeps,
  thread: Thread,
  input: AgentTurnInput,
  onEvent: (event: AgentEvent) => void,
  stopped: () => boolean,
  /** F2: how a launch reaches its person (Sideboard's tools and, for Claude, the permission channel). */
  turnTools?: TurnTools,
): Promise<SpawnTurnHandle> {
  const { boot, checkoutDir } = deps;
  let launchId: string | null = null;
  let tools: LaunchTools | null = null;
  const ended = () => {
    tools?.close();
    tools = null;
    if (launchId) deps.launchEnded(launchId);
    launchId = null;
  };
  const settled = (done: Promise<AgentTurnOutcome>): SpawnTurnHandle => ({ pid: undefined, kill: () => {}, done });
  const nothing = (exitCode: number | null) => settled(Promise.resolve({ exitCode, sessionId: thread.sessionId, assistantText: '', parts: [], usage: null }));
  let proc: AgentProcess;
  let parseLine: (line: string) => AgentEvent | AgentEvent[] | null;
  try {
    // The first turn on a new volume waits for its clone.
    await deps.checkoutReady();
    const launch = await deps.launchEnv(thread.id);
    launchId = launch.launchId;
    deps.launched(thread.id, launch.launchId);
    const trust = await deps.githubTrust();
    // Stop, archive or revoke arrived while the launch was being prepared: nothing is spawned.
    if (deps.dead()) return settled(NEVER);
    if (stopped()) {
      ended();
      return nothing(null);
    }
    const mcp = harnessMcp(boot.harness, launch.mcpServers ?? []);
    // The router's launch bearer stays with this host (S4's tunnel); the agent gets only its MCP servers.
    const env = harnessEnv(boot.harness, { ...deps.baseEnv, ...launch.env, ...mcp.env, ...trust });
    const gitDir = join(checkoutDir, '.git');
    let command: { argv: string[]; env: Record<string, string>; stdin?: string; duplex?: boolean };
    let channel: ((spawned: AgentProcess) => AgentProcess) | null = null;
    if (deps.harness) {
      command = { argv: deps.harness(input.prompt, { boot, env, checkoutDir, mcpArgs: mcp.args, mcpNames: mcp.names ?? [] }), env };
      parseLine = textLine;
    } else {
      // A harness that has not shipped is refused with the reason, whoever created the chat (H0).
      const refusal = cloudHarnessRefusal(boot.harness, deps.enabled);
      if (refusal) throw new Error(refusal);
      const adapter = getAdapter(thread.agent);
      tools = (await turnTools?.open(thread)) ?? null;
      const control = tools?.control;
      const turn = await adapter.buildTurn(thread, {
        ...input,
        isolated: {
          mcpArgs: [...mcp.args, ...(tools?.mcpArgs ?? [])],
          mcpNames: [...(mcp.names ?? []), ...(tools?.mcpNames ?? [])],
          env,
          writableRoots: existsSync(gitDir) ? [gitDir] : [],
          servers: launch.mcpServers ?? [],
          directive: tools?.directive,
          permissionChannel: Boolean(control),
        },
      });
      const full = { ...env, ...tools?.env, ...turn.env };
      applyPromptCacheTtlEnv(thread.agent, full);
      // Over the permission channel the prompt is a message on stdin, which then stays open.
      if (control) channel = (spawned) => control(spawned, turn.stdin ?? '');
      command = { argv: [turn.file, ...turn.args], env: full, ...(control ? { duplex: true } : turn.stdin ? { stdin: turn.stdin } : {}) };
      parseLine = (line) => adapter.parseEvent(line);
    }
    proc = deps.spawner.spawn({ ...command, cwd: existsSync(checkoutDir) ? checkoutDir : dirname(checkoutDir) });
    if (channel) proc = channel(proc);
  } catch (err) {
    ended();
    if (deps.dead()) return settled(NEVER);
    onEvent({ type: 'stderr', data: `Could not start: ${(err as Error).message}` });
    return nothing(1);
  }
  // `$file:` arguments are not expanded: the path is the agent's choice and would be read as this user.
  const finish = collectAgentTurn(thread, proc, parseLine, onEvent, { expandFileRefs: false });
  const closed = Promise.all([drained(proc.stdout), drained(proc.stderr)]);
  const done = proc.exit.then(async (exitCode) => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<void>((r) => (timer = setTimeout(r, DRAIN_MS)))]);
    clearTimeout(timer);
    if (deps.dead()) return NEVER;
    ended();
    return finish(exitCode);
  });
  return { pid: undefined, kill: () => proc.kill('SIGTERM'), done };
}
