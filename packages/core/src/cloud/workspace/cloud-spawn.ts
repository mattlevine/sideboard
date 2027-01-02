import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { CLOUD_KEY_FOR } from '../automation/grant.js';
import { getAdapter } from '../../agents/index.js';
import { applyPromptCacheTtlEnv } from '../../agents/spawn.js';
import { collectAgentTurn, type AgentTurnOutcome, type SpawnTurnHandle } from '../../agents/stream-turn.js';
import type { AgentTurnInput } from '../../agents/turn-input.js';
import type { AgentEvent, MessagePart, Thread } from '../../types/thread.js';
import type { PlaceEnvFiles } from '../env-files/place.js';
import type { SetupRun } from './setup.js';
import { setupCard } from './setup-card.js';
import { maskRunText } from './prompt-run-wire.js';
import { isRunSecret, secretsOf } from './setup-env.js';
import { normalizeParseResult } from '../../agents/message-parts.js';
import type { AgentProcess, AgentSpawner } from './agent-spawner.js';
import { continuedProcess, laterToolIds } from './continued-process.js';
import { cloudHarnessRefusal, SEALABLE_HARNESSES, type CloudHarnessId } from '../harnesses.js';
import { claudeSignInRejected, codexSignInRejected, harnessEnv, ORCHESTRATION_BUILTIN_TOOLS, ORCHESTRATION_ENV, type HarnessCommand } from './harness-launch.js';
import { CLAUDE_TOKEN_ENV, CODEX_AUTH_ENV, isSignInService, signInRefusal } from '../sign-in.js';
import { harnessMcp } from './harness-mcp.js';
import { signInHashes } from './model-gate.js';
import { RunFolders } from './run-folder.js';
import type { RunPlace } from './run-folder-root.js';
import { cloudRepoRules } from './repo-rules.js';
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
  /** `secrets`: what the launch was given, to keep out of anything said about its turn. */
  launched(chatId: string, launchId: string, secrets: string[]): void;
  /** C4: writes the launch's env files before the harness starts (env-files/place.ts). */
  placeEnvFiles?: PlaceEnvFiles | undefined;
  /** A prompt run's reset, before setup: resolves with what to tell the agent; throws when the run cannot start. */
  prepare?: ((chatId: string) => Promise<string | null>) | undefined;
  /** A run's files and command, after setup (run-folder.ts); as `prepare`. `env`: for the command. */
  lay?: ((chatId: string, env: Record<string, string>, stopped: () => boolean) => Promise<string | null>) | undefined;
  /** Where turns start while a run's files are laid out; null otherwise. */
  runPlace?: (() => Promise<RunPlace | null>) | undefined;
  /** This turn is a prompt run's (or the host's follow-up to one): nobody is watching it. */
  unattended?: ((chatId: string) => boolean) | undefined;
  /** C5: waits for the repo's setup; resolves with a failure this chat has not been shown (setup.ts). */
  setup?: ((chatId: string, stopped: () => boolean) => Promise<SetupRun | null>) | undefined;
  launchEnded(launchId: string): void;
  /** SL2: the vendor refused the sign-in this launch carried. */
  signInRejected(launchId: string): void;
  /** A sealed run: the sign-ins this launch carries, for the egress proxy to hold its model calls to (model-gate.ts). */
  noteSignIns?: ((hashes: string[]) => void) | undefined;
  /** SL3: put Codex's `auth.json` where the agent reads it. */
  /** `home`: the run's, while a run's files are laid out. */
  writeSignInFile(auth: string, home?: string): Promise<void>;
  /** The workspace host is stopping: nothing this turn does is written any more. */
  dead(): boolean;
};

/** After the process exits, how long its pipes may stay open (a child it left behind). */
const DRAIN_MS = 2_000;

/** A turn of a stopping host never settles: the next boot marks it stopped. */
const NEVER = new Promise<AgentTurnOutcome>(() => {});

/** Every secret value this launch carries: what was released, Codex's own tokens, and what reaches its MCP servers. */
function launchSecrets(launch: LaunchEnvResponse): string[] {
  const named: [string, unknown][] = [['LAUNCH_TOKEN', launch.bearer]];
  try {
    const auth = JSON.parse(launch.env[CODEX_AUTH_ENV] ?? '{}') as { OPENAI_API_KEY?: unknown; tokens?: Record<string, unknown> };
    named.push(['OPENAI_API_KEY', auth.OPENAI_API_KEY], ...Object.entries(auth.tokens ?? {}));
  } catch {
    // Not an auth.json: the whole value is already listed.
  }
  for (const server of launch.mcpServers ?? []) {
    named.push(...Object.entries(server.env ?? {}));
    for (const [name, v] of Object.entries(server.headers ?? {})) named.push([name, v], [name, v.replace(/^Bearer\s+/i, '')]);
  }
  const values = [...secretsOf(launch.env, launch.envFiles, isRunSecret), ...named.flatMap(([name, v]) => (typeof v === 'string' && isRunSecret(name, v) ? [v] : []))];
  // A value of several lines can be printed a line at a time.
  return values.flatMap((v) => (v.includes('\n') ? [v, ...v.split('\n').map((line) => line.trim()).filter((line) => line.length >= 8)] : [v]));
}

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
  let secrets: string[] = [];
  // A run's error lines are masked as they arrive, since everything after this cuts them to length.
  const heard = (event: AgentEvent) => onEvent(event.type === 'stderr' && deps.unattended?.(thread.id) ? { ...event, data: maskRunText(event.data, secrets) } : event);
  const ended = () => {
    tools?.close();
    tools = null;
    if (launchId) deps.launchEnded(launchId);
    launchId = null;
  };
  const settled = (done: Promise<AgentTurnOutcome>): SpawnTurnHandle => ({ pid: undefined, kill: () => {}, done });
  const nothing = (exitCode: number | null) => settled(Promise.resolve({ exitCode, sessionId: thread.sessionId, assistantText: '', parts: [], usage: null }));
  let proc: AgentProcess;
  let card: MessagePart[] = [];
  let parseLine: (line: string) => AgentEvent | AgentEvent[] | null;
  try {
    // The first turn on a new volume waits for its clone.
    await deps.checkoutReady();
    const prepared = await deps.prepare?.(thread.id);
    if (prepared) input = { ...input, prompt: `${prepared}\n\n${input.prompt}` };
    // C5: before the first turn, and again after a lockfile changed. A failure shows, and the turn runs anyway.
    const failed = await deps.setup?.(thread.id, stopped);
    if (deps.dead()) return settled(NEVER);
    if (stopped()) return nothing(null);
    if (failed) card = setupCard(failed, onEvent);
    // A sealed run is one only where its agent's web tools can be turned off.
    if (boot.promptAutomation?.sealed && !deps.harness && !SEALABLE_HARNESSES.has(boot.harness)) throw new Error('this agent cannot be kept off the web, so it does not run a sealed automation');
    const launch = await deps.launchEnv(thread.id);
    launchId = launch.launchId;
    secrets = launchSecrets(launch);
    deps.launched(thread.id, launch.launchId, secrets);
    // A run gets no Vercel or Supabase token, only the host's stand-ins for the ones its approval names. A run sent
    // into one of the person's workspaces gets that workspace's keys, so those are taken out here.
    if (deps.unattended?.(thread.id)) {
      for (const name of Object.values(CLOUD_KEY_FOR)) if (!boot.promptAutomation || !launch.connections?.includes(name)) delete launch.env[name];
    }
    if (boot.promptAutomation?.sealed) deps.noteSignIns?.(signInHashes(launch.env));
    // The run's command gets its stand-ins the way the agent does.
    const standIns = Object.fromEntries((boot.promptAutomation ? (launch.connections ?? []) : []).flatMap((name) => (launch.env[name] ? [[name, launch.env[name]!]] : [])));
    const laid = await deps.lay?.(thread.id, { ...(await deps.githubTrust()), ...standIns }, stopped);
    if (laid) input = { ...input, prompt: `${laid}\n\n${input.prompt}` };
    const place = (await deps.runPlace?.()) ?? null;
    if (deps.dead()) return settled(NEVER);
    if (stopped()) {
      ended();
      return nothing(null);
    }
    const trust = await deps.githubTrust();
    try {
      const note = await deps.placeEnvFiles?.(thread.id, launch.envFiles);
      if (note) input = { ...input, prompt: `${note}\n\n${input.prompt}` };
    } catch (err) {
      // The turn still runs, as on the Mac with a file missing, and says so.
      onEvent({ type: 'stderr', data: `Env files: ${(err as Error).message}` });
    }
    // Stop, archive or revoke arrived while the launch was being prepared: nothing is spawned.
    if (deps.dead()) return settled(NEVER);
    if (stopped()) {
      ended();
      return nothing(null);
    }
    const mcp = harnessMcp(boot.harness, launch.mcpServers ?? []);
    // The router's launch bearer stays with this host (S4's tunnel); the agent gets only its MCP servers.
    // A run's files are at the Mac's paths: the turn starts there, with the run's home.
    const env = harnessEnv(boot.harness, { ...deps.baseEnv, ...launch.env, ...mcp.env, ...trust, ...(place ? { HOME: place.home } : {}) });
    const cwd = place?.cwd ?? (existsSync(checkoutDir) ? checkoutDir : dirname(checkoutDir));
    // Nobody watches: what its programs ask for and do not find is written down.
    const tracer = place && deps.unattended?.(thread.id) ? place.tracer : [];
    // A tracer does not see files opened through io_uring.
    if (tracer.length) env.UV_USE_IO_URING = '0';
    const codexAuth = boot.harness === 'codex' ? launch.env[CODEX_AUTH_ENV] : undefined;
    if (codexAuth) {
      // A revoke's kill can take the write with it; the turn is over then, so nothing is said.
      await deps.writeSignInFile(codexAuth, place?.home).catch((err: Error) => {
        if (!stopped()) throw err;
      });
      if (deps.dead()) return settled(NEVER);
      if (stopped()) {
        ended();
        return nothing(null);
      }
    }
    const gitDir = join(checkoutDir, '.git');
    const start = (command: { argv: string[]; env: Record<string, string>; stdin?: string; duplex?: boolean }) =>
      deps.spawner.spawn({ ...command, argv: [...tracer, ...command.argv], cwd });
    if (deps.harness) {
      proc = start({ argv: deps.harness(input.prompt, { boot, env, checkoutDir, mcpArgs: mcp.args, mcpNames: mcp.names ?? [] }), env });
      parseLine = textLine;
    } else {
      // A harness that has not shipped is refused with the reason, whoever created the chat (H0).
      const refusal = cloudHarnessRefusal(boot.harness, deps.enabled);
      if (refusal) throw new Error(refusal);
      const orchestration = boot.kind === 'orchestration';
      // A scheduled run uses what was shared with the cloud, and none of the account's own claude.ai connectors.
      const noConnectors = orchestration || Boolean(boot.promptAutomation);
      if (orchestration && thread.agent !== 'claude') throw new Error('In your cloud an orchestration chat runs on Claude only.');
      const adapter = getAdapter(thread.agent);
      tools = (await turnTools?.open(thread, { bearer: launch.bearer })) ?? null;
      const control = tools?.control;
      const settings = thread.agent === 'claude' ? await cloudRepoRules(deps.spawner, checkoutDir, deps.baseEnv) : undefined;
      const run = async (record: Thread, turnInput: AgentTurnInput) => {
        const turn = await adapter.buildTurn(record, {
          ...turnInput,
          isolated: {
            mcpArgs: [...mcp.args, ...(tools?.mcpArgs ?? [])],
            mcpNames: [...(mcp.names ?? []), ...(tools?.mcpNames ?? [])],
            env,
            writableRoots: [...(existsSync(gitDir) ? [gitDir] : []), ...(place ? RunFolders.writable(place) : [])],
            ...(boot.promptAutomation?.sealed ? { noWeb: true } : {}),
            servers: launch.mcpServers ?? [],
            directive: tools?.directive,
            settings,
            permissionChannel: Boolean(control),
            ...(orchestration ? { builtinTools: ORCHESTRATION_BUILTIN_TOOLS } : {}),
          },
        });
        const full = { ...env, ...tools?.env, ...turn.env, ...(noConnectors ? ORCHESTRATION_ENV : {}) };
        applyPromptCacheTtlEnv(thread.agent, full);
        // Over the permission channel the prompt is a message on stdin, which then stays open.
        const spawned = start({ argv: [turn.file, ...turn.args], env: full, ...(control ? { duplex: true } : turn.stdin ? { stdin: turn.stdin } : {}) });
        return control ? control(spawned, turn.stdin ?? '') : spawned;
      };
      let session = thread.sessionId;
      let continued = false;
      // SL2: only a launch that carried the sign-in can say the sign-in was refused.
      const service = isSignInService(thread.agent) ? thread.agent : null;
      let signedIn = service === 'claude' ? Boolean(env[CLAUDE_TOKEN_ENV]) : service === 'codex' && Boolean(codexAuth);
      const refused = service === 'codex' ? codexSignInRejected : claudeSignInRejected;
      parseLine = (line) => {
        if (signedIn && service && launchId && refused(line)) {
          signedIn = false;
          deps.signInRejected(launchId);
          // ChatGPT's token the host can renew; only it knows whether the person has to sign in again.
          onEvent({ type: 'stderr', data: service === 'claude' ? `${signInRefusal('claude', 'rejected')}\n` : 'ChatGPT refused the token. Send again; if it repeats, sign in under Settings → Cloud on your Mac.\n' });
        }
        const events = normalizeParseResult(adapter.parseEvent(line));
        for (const event of events) if (event.type === 'session_id') session = event.data;
        return continued ? events.map(laterToolIds) : events;
      };
      const record = place ? { ...thread, worktreePath: place.cwd } : thread;
      proc = await run(record, input);
      // F2: a plan approved in a read-only Codex process is carried out in this same turn.
      const followUp = tools?.followUp;
      if (followUp) {
        proc = continuedProcess(
          proc,
          async () => {
            const prompt = followUp();
            if (!prompt || !session || stopped() || deps.dead()) return null;
            continued = true;
            return run({ ...record, planMode: false, sessionId: session }, { ...input, prompt });
          },
          DRAIN_MS,
        );
      }
    }
  } catch (err) {
    ended();
    if (deps.dead()) return settled(NEVER);
    heard({ type: 'stderr', data: `Could not start: ${(err as Error).message}` });
    return nothing(1);
  }
  // `$file:` arguments are not expanded: the path is the agent's choice and would be read as this user.
  const finish = collectAgentTurn(thread, proc, parseLine, heard, { expandFileRefs: false });
  const closed = Promise.all([drained(proc.stdout), drained(proc.stderr)]);
  const done = proc.exit.then(async (exitCode) => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closed, new Promise<void>((r) => (timer = setTimeout(r, DRAIN_MS)))]);
    clearTimeout(timer);
    if (deps.dead()) return NEVER;
    ended();
    const outcome = await finish(exitCode);
    return card.length ? { ...outcome, parts: [...card, ...outcome.parts] } : outcome;
  });
  return { pid: undefined, kill: () => proc.kill('SIGTERM'), done };
}
