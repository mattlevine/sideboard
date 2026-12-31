import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseSettingsText, type ParsedSettings } from '../../hook/settings-parse.js';
import type { EnvDelivery } from '../env-files/wire.js';
import type { AgentProcess, AgentSpawner } from './agent-spawner.js';
import { copyRootFiles, hasCloudSettings, probeRepo, type AsAgent, type RepoProbe } from './repo-probe.js';
import { masked, secretsOf, setupEnv } from './setup-env.js';
import type { LaunchEnvResponse } from './wire.js';

/**
 * A cloud workspace's repo setup (docs/system/self-hosted-cloud.md §25.4,
 * §25.9, C5): `scripts.setup_cloud`, else `scripts.setup`, run as uid `agent`
 * once the machine is built and before its first turn. A marker in the host's
 * store (which the agent cannot write) says what it ran against, so a stop and
 * start does not repeat it; a changed lockfile runs it again, and the person
 * can. A failure or a timeout is shown, and the turn runs anyway.
 */

export const SETUP_TIMEOUT_MS = 15 * 60_000;

/** As the workspace's row says it. */
export type SetupState = 'setup-running' | 'setup-done' | 'setup-failed' | 'setup-timed-out';

export type SetupRun = { id: string; command: string; outcome: 'done' | 'failed' | 'timed-out'; exitCode: number | null; tail: string; at: number };

export type SetupDeps = {
  checkoutDir: string;
  storeDir: string;
  spawner: AgentSpawner;
  baseEnv: Record<string, string>;
  name: string;
  /** A setup launch: the project's released keys and env files, and no harness's sign-in. */
  launch(): Promise<LaunchEnvResponse>;
  launchEnded(launchId: string): void;
  placeEnvFiles(delivery: EnvDelivery | undefined): Promise<unknown>;
  githubTrust(): Promise<Record<string, string>>;
  report(state: SetupState): void;
  dead(): boolean;
  say(line: string): void;
  now(): number;
  timeoutMs?: number | undefined;
};

type Marker = { lockHash: string; run: SetupRun; told: string[] };

const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
const LOG_MAX = 1024 * 1024;
/** After the script exits, how long its pipes may stay open (a server it left behind). */
const DRAIN_MS = 2_000;

export class CloudSetup {
  private logBytes: number | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private proc: AgentProcess | null = null;
  private aborted = false;
  private forcing = false;
  /** Set while the script runs: the machine is not idle. */
  running = false;
  /** The settings as last read, for what a turn is told. */
  private parsed: ParsedSettings | null = null;

  constructor(private readonly deps: SetupDeps) {}

  private get as(): AsAgent {
    return { spawner: this.deps.spawner, checkoutDir: this.deps.checkoutDir, env: this.deps.baseEnv };
  }

  private file = (name: string) => join(this.deps.storeDir, name);

  private load(): Marker | null {
    try {
      return JSON.parse(readFileSync(this.file('setup.json'), 'utf8')) as Marker;
    } catch {
      return null;
    }
  }

  private save(marker: Marker): void {
    mkdirSync(this.deps.storeDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.file('setup.json.tmp'), JSON.stringify(marker), { mode: 0o600 });
    renameSync(this.file('setup.json.tmp'), this.file('setup.json'));
  }

  /** Kept to two files of LOG_MAX: a setup can print for its whole 15 minutes. */
  private log(line: string): void {
    const path = this.file('setup.log');
    const text = `${new Date(this.deps.now()).toISOString()} ${line}\n`;
    this.logBytes ??= existsSync(path) ? statSync(path).size : 0;
    if (this.logBytes > 0 && this.logBytes + text.length > LOG_MAX) {
      renameSync(path, `${path}.1`);
      this.logBytes = 0;
    }
    appendFileSync(path, text, { mode: 0o600 });
    this.logBytes += Buffer.byteLength(text);
  }

  /**
   * A run the machine died under left its `setup.running` behind, and the row
   * saying "running". Say it failed, and forget what it ran against so it runs again.
   */
  private recover(): void {
    const flag = this.file('setup.running');
    if (!existsSync(flag)) return;
    const command = readFileSync(flag, 'utf8');
    rmSync(flag, { force: true });
    const run: SetupRun = { id: randomBytes(8).toString('hex'), command, outcome: 'failed', exitCode: null, tail: 'Setup was interrupted before it finished.', at: this.deps.now() };
    this.save({ lockHash: '', run, told: [] });
    this.deps.report('setup-failed');
  }

  lastRun(): SetupRun | null {
    return this.load()?.run ?? null;
  }

  /** The settings in the checkout now; null where there are none or they cannot be read. */
  async settings(): Promise<ParsedSettings | null> {
    if (!hasCloudSettings(this.deps.checkoutDir)) return (this.parsed = null);
    try {
      const probe = await probeRepo(this.as);
      return (this.parsed = probe.settings === null ? null : parseSettingsText(probe.settings, sourceOf(probe)));
    } catch {
      return this.parsed;
    }
  }

  /** Run setup if it has not run for these lockfiles (`force`: whatever they are). One at a time. */
  ensure(opts: { force?: boolean } = {}): Promise<void> {
    const next = this.chain.then(() => this.check(opts.force === true));
    this.chain = next.catch((err: unknown) => this.deps.say(`setup: ${(err as Error).message}`));
    return this.chain as Promise<void>;
  }

  /** What setup installed is gone (a reset that moved ignored files aside): it runs again. */
  forget(): void {
    const marker = this.load();
    if (marker) this.save({ ...marker, lockHash: '' });
  }

  /** Run `work` with no setup running under it, and hold later ones until it ends. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** The person's Run setup again. False when one of theirs is already queued or running. */
  runAgain(): boolean {
    if (this.forcing) return false;
    this.forcing = true;
    void this.ensure({ force: true }).finally(() => (this.forcing = false));
    return true;
  }

  /** Revoke, Lock or a stop: what runs ends, and nothing is recorded, so it runs again. */
  abort(): void {
    if (!this.proc) return;
    this.aborted = true;
    this.proc.kill('SIGTERM');
  }

  /**
   * Before a turn: wait for setup, unless the person stops the turn. Resolves
   * with a failed run this chat has not been shown yet.
   */
  async forTurn(chatId: string, stopped: () => boolean): Promise<SetupRun | null> {
    let poll: NodeJS.Timeout | undefined;
    await Promise.race([
      this.ensure(),
      new Promise<void>((resolve) => (poll = setInterval(() => (stopped() || this.deps.dead()) && resolve(), 100))),
    ]);
    clearInterval(poll);
    if (stopped() || this.deps.dead() || this.running) return null;
    const marker = this.load();
    if (!marker || marker.run.outcome === 'done' || marker.told.includes(chatId)) return null;
    this.save({ ...marker, told: [...marker.told, chatId] });
    return marker.run;
  }

  private async check(force: boolean): Promise<void> {
    if (this.deps.dead() || !existsSync(join(this.deps.checkoutDir, '.git'))) return;
    this.recover();
    if (!hasCloudSettings(this.deps.checkoutDir)) {
      this.parsed = null;
      return;
    }
    const probe = await probeRepo(this.as);
    if (probe.settings === null) return;
    const marker = this.load();
    try {
      this.parsed = parseSettingsText(probe.settings, sourceOf(probe));
    } catch {
      // Not the parser's message, which quotes the file. Tried again once the file can be read.
      this.parsed = null;
      const id = `settings-${createHash('sha256').update(probe.settings).digest('hex').slice(0, 16)}`;
      if (marker?.run.id === id && !force) return;
      this.save({ lockHash: '', run: { id, command: '', outcome: 'failed', exitCode: null, tail: `${probe.source} is not valid TOML, so setup did not run.`, at: this.deps.now() }, told: [] });
      this.deps.report('setup-failed');
      return;
    }
    const command = (this.parsed.setupCloud ?? this.parsed.setup)?.trim();
    if (!command) return;
    if (!force && marker?.lockHash === probe.lockHash) return;
    await this.run(command, probe);
  }

  private async run(command: string, probe: RepoProbe): Promise<void> {
    this.aborted = false;
    this.running = true;
    mkdirSync(this.deps.storeDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.file('setup.running'), command.slice(0, 500), { mode: 0o600 });
    this.deps.report('setup-running');
    this.log(`setup: ${command.split('\n')[0]!.slice(0, 200)}`);
    const tail: string[] = [];
    let exitCode: number | null = null;
    let timedOut = false;
    let started = false;
    let launchId: string | null = null;
    try {
      const launch = await this.deps.launch();
      launchId = launch.launchId;
      const secrets = secretsOf(launch.env, launch.envFiles);
      const note = (line: string) => {
        if (this.deps.dead()) return;
        const clean = masked(line, secrets).slice(0, 2000);
        this.log(clean);
        tail.push(clean);
        if (tail.length > TAIL_LINES) tail.shift();
      };
      // §25.5: the env files are in the checkout before setup runs.
      await this.deps.placeEnvFiles(launch.envFiles).catch((err: unknown) => note(`Env files: ${(err as Error).message}`));
      const rootDir = join(this.deps.baseEnv.HOME ?? dirname(this.deps.checkoutDir), '.sideboard-root');
      await copyRootFiles(this.as, rootDir, launch.envFiles?.files.map((f) => f.path) ?? []);
      const env = setupEnv({ base: this.deps.baseEnv, released: launch.env, connections: launch.connections, trust: await this.deps.githubTrust(), checkoutDir: this.deps.checkoutDir, rootDir, name: this.deps.name });
      if (this.deps.dead()) return;
      const proc = this.deps.spawner.spawn({ argv: ['/bin/bash', '-lc', command], env, cwd: this.deps.checkoutDir });
      this.proc = proc;
      started = true;
      createInterface({ input: proc.stdout }).on('line', note);
      createInterface({ input: proc.stderr }).on('line', note);
      const closed = Promise.all([proc.stdout, proc.stderr].map((s) => new Promise<void>((r) => void s.once('end', r).once('close', r).once('error', () => r()))));
      const limit = setTimeout(() => {
        timedOut = true;
        proc.kill('SIGTERM');
      }, this.deps.timeoutMs ?? SETUP_TIMEOUT_MS);
      exitCode = await proc.exit;
      clearTimeout(limit);
      let drain: NodeJS.Timeout | undefined;
      await Promise.race([closed, new Promise<void>((r) => (drain = setTimeout(r, DRAIN_MS)))]);
      clearTimeout(drain);
    } catch (err) {
      tail.push(`Setup could not start: ${(err as Error).message}`);
      this.log(tail.at(-1)!);
    } finally {
      this.proc = null;
      this.running = false;
      if (launchId) this.deps.launchEnded(launchId);
    }
    if (this.aborted || this.deps.dead()) {
      this.deps.report('setup-failed');
      return;
    }
    const outcome = timedOut ? 'timed-out' : exitCode === 0 ? 'done' : 'failed';
    this.log(`setup ${outcome}${exitCode === null ? '' : ` (exit ${exitCode})`}`);
    // Setup may write the lockfile itself: what it left is what a later change is measured from.
    const after = await probeRepo(this.as).catch(() => probe);
    // One that never started (no keys to be had just now) is tried again before the next turn.
    this.save({
      lockHash: started ? after.lockHash : '',
      run: { id: randomBytes(8).toString('hex'), command: command.slice(0, 500), outcome, exitCode, tail: tail.join('\n').slice(-TAIL_CHARS), at: this.deps.now() },
      told: [],
    });
    rmSync(this.file('setup.running'), { force: true });
    this.deps.report(`setup-${outcome}`);
  }
}

const sourceOf = (probe: RepoProbe) => (probe.source?.startsWith('.conductor') ? 'conductor' : 'sideboard');
