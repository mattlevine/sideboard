/**
 * One firing in the cloud (docs/system/cloud-automations-sandbox.md): the host
 * forks the automation's own Sprite from the automation template, starts it,
 * hands the machine the bundle, waits for one result and stops it cold. The host
 * runs no script code; it stores bytes and drives the Sprite. Nothing here runs
 * unless the host lists `AUTOMATIONS_FEATURE`.
 */
import { randomBytes } from 'node:crypto';
import { ATTEMPT_OUTPUT_BYTES, automationsListed, checkBundle, MAX_NOTIFICATIONS, NOTIFICATION_BYTES, RESULT_MARKER, STATE_LIMIT_BYTES, type SandboxLink, type SandboxRequest, type SandboxResponse } from '../automation/sandbox.js';
import type { AutomationBundle, AutomationRunResult } from '../automation/types.js';
import { workspacePolicy } from '../sprites/egress.js';
import { isStackLabel } from '../sprites/connectors.js';
import { automationLabel, automationPrefix, automationSpriteName } from '../sprites/naming.js';
import { isNotFound, type SpritesApi } from '../sprites/sprites-api.js';
import { hostListsOf } from './host-options.js';
import { runDetached } from './automation-exec.js';
import type { CloudHost } from './cloud-host.js';
import { AutomationBudget, AutomationStateFile, type AutomationBudgetOptions } from './pool-automation.js';

export type AutomationRefusalCode = 'off' | 'not-serving' | 'locked' | 'busy' | 'bundle' | 'budget' | 'sprite-limit' | 'usage-unknown' | 'sprite' | 'stopped' | 'run';

/** The firing did not happen, or gave no result: what the run history and the stopped-watch alert say. */
export class AutomationRunRefused extends Error {
  constructor(
    readonly code: AutomationRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

export type AutomationSandboxOptions = {
  stack: string;
  /** The automation template and its checkpoint, from `deploy`. */
  template: string;
  checkpoint: string;
  maxMonthlyCents: number;
  maxSpriteCents?: number;
  /** The automation token (`<stack>-ws-a-`). */
  api: SpritesApi;
  /** The fork token: fork the template, create under `<stack>-ws-`. */
  fork: SpritesApi;
  usage?: SpritesApi;
  now?: () => number;
  tickMs?: number;
  /** The longest wait between two looks at a run that is going. */
  pollMs?: number;
  /** Tests: a home folder the machine could not make (a temp one). */
  checkHome?: (home: string) => void;
};

export type RunOptions = {
  /** {@link AutomationSandboxes.mark} from when the firing began: a stop since then refuses the run. */
  since?: number;
  /**
   * The keys slice's: called once the Sprite is running and before the run, to
   * pin it for the host link. What it returns is called before the Sprite stops.
   */
  prepare?: (sprite: { name: string; api: SpritesApi }) => Promise<void | (() => Promise<void> | void)>;
  /** Given to the machine when the run holds keys. */
  link?: SandboxLink;
};

const RUN_EXTRA_MS = 3 * 60_000;
/** Inside the claim's 25 minutes (the design's run limit). */
const RUN_LIMIT_MS = 23 * 60_000;
const HOLD_EXTRA_MS = 2 * 60_000;
const POLL_MS = 5_000;
/** Runs going at once: the platform shares a limit on running machines with the workspaces. The rest wait their turn. */
export const AUTOMATION_RUNS_AT_ONCE = 4;

const text = (v: unknown, max: number): string => String(typeof v === 'string' ? v : '').slice(0, max);

/** The machine's answer, rebuilt field by field: a script ran in there. */
export function parseResult(stdout: string, bundle: AutomationBundle): AutomationRunResult {
  const line = stdout.split('\n').reverse().find((l) => l.startsWith(RESULT_MARKER));
  if (!line) throw new AutomationRunRefused('run', 'the machine gave no result');
  const response = JSON.parse(line.slice(RESULT_MARKER.length)) as SandboxResponse;
  if (!response.ok) throw new AutomationRunRefused('run', text(response.error, 300) || 'the run did not start');
  const r = response.result;
  if (!r || !Array.isArray(r.attempts) || !Array.isArray(r.notifications)) throw new AutomationRunRefused('run', 'the result is malformed');
  const named = new Set(bundle.grant.stateFiles);
  let state: AutomationRunResult['state'] = null;
  if (r.counted === true && Array.isArray(r.state)) {
    let room = STATE_LIMIT_BYTES;
    state = r.state.map((f) => {
      if (!named.delete(f?.path) || f.role !== 'state' || typeof f.bytes !== 'string' || !/^[A-Za-z0-9_-]*$/.test(f.bytes) || !Number.isFinite(f.mtimeMs)) throw new AutomationRunRefused('run', 'the state is not the files this automation names');
      room -= Buffer.byteLength(f.bytes, 'base64url');
      if (room < 0) throw new AutomationRunRefused('run', 'the state files are over the limit');
      return { path: f.path, role: 'state' as const, mtimeMs: f.mtimeMs, bytes: f.bytes };
    });
  }
  return {
    attempts: r.attempts.slice(0, 2).map((a) => ({ status: text(a?.status, 16), output: text(a?.output, 2 * ATTEMPT_OUTPUT_BYTES) })),
    notifications: r.notifications.slice(0, MAX_NOTIFICATIONS).map((n) => text(n, NOTIFICATION_BYTES)),
    quiet: r.quiet === true,
    counted: r.counted === true,
    refused: [],
    state,
  };
}

export class AutomationSandboxes {
  private readonly file: AutomationStateFile;
  readonly budget: AutomationBudget;
  /** Automation id → its Sprite, while a run is going. */
  private readonly running = new Map<string, string>();
  /** Stops asked for, by automation, whether or not a run was going. A firing is held to the count it began with. */
  private readonly stops = new Map<string, { count: number; reason: string }>();
  /** Deleted while its run was going: the run removes what it made after that. */
  private readonly deleted = new Set<string>();
  /** Sprites being stopped: a run waits, or the stop could land on it. */
  private readonly stopping = new Map<string, Promise<boolean>>();
  private slots = 0;
  private readonly waiting = new Set<() => void>();
  /** Told of the budget stop and of Lock: what else runs on this budget stops too. */
  readonly stopHooks = new Set<(reason: string) => void>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly host: CloudHost,
    private readonly o: AutomationSandboxOptions,
  ) {
    this.now = o.now ?? (() => host.now());
    this.file = new AutomationStateFile(host.store.dir);
    const budget: AutomationBudgetOptions = { stack: o.stack, maxMonthlyCents: o.maxMonthlyCents, maxSpriteCents: o.maxSpriteCents, api: o.api, usage: o.usage, now: this.now };
    this.budget = new AutomationBudget(host, this.file, budget, () => this.stopAll('automation budget reached'));
  }

  start(): void {
    this.timer = setInterval(() => void this.sweep().catch(() => {}), this.o.tickMs ?? 60_000);
    this.timer.unref?.();
    void this.sweep().catch(() => {});
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Where an automation's stops stand. A firing takes it once, and hands it to each of its runs. */
  mark(id: string): number {
    return this.stops.get(id)?.count ?? 0;
  }

  private halt(id: string, reason: string): void {
    this.stops.set(id, { count: this.mark(id) + 1, reason });
  }

  private gate(id: string, since: number): void {
    if (!automationsListed(hostListsOf(this.host.opts))) throw new AutomationRunRefused('off', 'this host does not run automations');
    if (this.host.locked) throw new AutomationRunRefused('locked', 'your cloud is locked');
    // Hold (§2.7) starts no machine until one of the person's devices has checked the host.
    if (this.host.hostState !== 'serving') throw new AutomationRunRefused('not-serving', 'your cloud host is not serving yet');
    if (this.mark(id) !== since) throw new AutomationRunRefused('stopped', `stopped: ${this.stops.get(id)!.reason}`);
  }

  /**
   * Run one bundle. `env` is the run's placeholders and CA variables, never a
   * key. The caller applies what the host refused during it (`withRefusals`).
   */
  async run(bundle: AutomationBundle, env: Record<string, string>, opts: RunOptions = {}): Promise<AutomationRunResult> {
    try {
      checkBundle(bundle, this.o.checkHome ? { home: this.o.checkHome } : {});
    } catch (err) {
      throw new AutomationRunRefused('bundle', (err as Error).message);
    }
    const { id, timeoutMinutes } = bundle.grant;
    // A firing never overlaps one of the same automation; this is taken before anything is awaited.
    if (this.running.has(id)) throw new AutomationRunRefused('busy', 'a run of this automation is going');
    const name = automationSpriteName(this.o.stack, id);
    this.running.set(id, name);
    const since = opts.since ?? this.mark(id);
    this.deleted.delete(id);
    let started = false;
    let release: (() => void) | null = null;
    let cleanup: void | (() => Promise<void> | void) = undefined;
    try {
      this.gate(id, since);
      release = await this.place(() => this.gate(id, since));
      await this.stopping.get(name);
      const refusal = await this.budget.refusal(name);
      if (refusal) throw new AutomationRunRefused(refusal.code, refusal.reason);
      this.gate(id, since);
      await this.ensureSprite(id, name);
      this.gate(id, since);
      const execMs = Math.min(2 * timeoutMinutes * 60_000 + RUN_EXTRA_MS, RUN_LIMIT_MS);
      started = true;
      await this.o.api.keepAwake(name, execMs + HOLD_EXTRA_MS);
      this.host.audit('automation-run-start', { automation: id, sprite: name });
      this.gate(id, since);
      cleanup = await opts.prepare?.({ name, api: this.o.api });
      // In memory, and removed by the machine before the command starts.
      const path = `/dev/shm/sideboard-automation-${randomBytes(12).toString('hex')}.json`;
      const request: SandboxRequest = { bundle, env, ...(opts.link ? { link: opts.link } : {}) };
      await this.o.api.writeFile(name, path, JSON.stringify(request), '0600');
      const output = await runDetached(this.o.api, name, { request: path, limitMs: execMs, pollMs: this.o.pollMs ?? POLL_MS, now: this.now, check: () => this.gate(id, since) });
      this.gate(id, since);
      const result = parseResult(output, bundle);
      this.host.audit('automation-run-end', { automation: id, counted: result.counted, quiet: result.quiet, attempts: result.attempts.length });
      return result;
    } catch (err) {
      // A Lock or a stop ends the exec under us: say that, not what the dying Sprite said.
      if (started) this.gate(id, since);
      const refused = err instanceof AutomationRunRefused ? err : new AutomationRunRefused(started ? 'run' : 'sprite', String((err as Error).message ?? err).slice(0, 300));
      this.host.audit('automation-run-refused', { automation: id, code: refused.code });
      throw refused;
    } finally {
      // A result, or the reason there is none, is never lost to what follows it.
      try {
        if (cleanup) await cleanup();
      } catch (err) {
        this.audit('automation-cleanup-failed', name, err);
      }
      if (started) await this.stopSprite(name);
      if (this.deleted.has(id)) await this.removeSprite(name).catch((err: unknown) => this.audit('automation-delete-failed', name, err));
      this.running.delete(id);
      release?.();
      if (started) void this.budget.read().catch(() => {});
    }
  }

  /**
   * A place among the runs going, shared with prompt runs. `check` is asked after
   * each wait and throws for one that may no longer wait. Returns its release.
   */
  async place(check: () => void): Promise<() => void> {
    while (this.slots >= AUTOMATION_RUNS_AT_ONCE) {
      await new Promise<void>((resolve) => this.waiting.add(resolve));
      check();
    }
    this.slots++;
    return () => {
      this.slots--;
      this.wake();
    };
  }

  /** Those waiting for a place look again. */
  wake(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const next of waiting) next();
  }

  private audit(event: string, sprite: string, err: unknown): void {
    this.host.audit(event, { sprite, error: String((err as Error).message ?? err).slice(0, 120) });
  }

  /** The automation's Sprite from the current template, carrying its own label and no other. */
  private async ensureSprite(id: string, name: string): Promise<void> {
    let sprite = await this.o.api.getSprite(name);
    // A new release or Vercel version: the old one goes. Checkpoint ids count per Sprite, so two templates share them.
    const from = this.file.state.sprites[name];
    if (sprite && (from?.template !== this.o.template || from.checkpoint !== this.o.checkpoint)) {
      await this.o.api.destroySprite(name);
      sprite = null;
    }
    // Never two runs on one machine: one left running (a stop that failed, a host restart) is stopped first.
    if (sprite && sprite.status !== 'cold' && !(await this.stopSprite(name))) throw new AutomationRunRefused('sprite', 'the machine of an earlier run could not be stopped');
    if (!sprite) {
      await this.o.fork.forkSprite(this.o.template, this.o.checkpoint, name);
      await this.o.api.setPolicy(name, workspacePolicy());
      this.file.state.sprites[name] = { id, template: this.o.template, checkpoint: this.o.checkpoint };
      this.file.save();
      sprite = await this.o.api.getSprite(name);
    }
    // A shared Connector admits by label (§21.23): an automation's Sprite must carry none of them.
    if (!sprite || !sprite.labels.includes(automationLabel(this.o.stack)) || sprite.labels.some((l) => isStackLabel(this.o.stack, l))) {
      throw new AutomationRunRefused('sprite', 'the automation template is mislabelled; run deploy again');
    }
  }

  /** Cold: memory, the run folder and every process end with it. A failure is retried by the sweep. */
  private stopSprite(name: string): Promise<boolean> {
    const stop: Promise<boolean> = this.stopCold(name).finally(() => {
      if (this.stopping.get(name) === stop) this.stopping.delete(name);
    });
    this.stopping.set(name, stop);
    return stop;
  }

  private async stopCold(name: string): Promise<boolean> {
    try {
      await this.o.api.releaseKeepAwake(name).catch(() => {});
      await this.o.api.stopSprite(name, { cold: true });
      return true;
    } catch (err) {
      if (isNotFound(err)) return true;
      this.audit('automation-stop-failed', name, err);
      return false;
    }
  }

  private async automationSprites() {
    const prefix = automationPrefix(this.o.stack);
    return (await this.o.api.listSprites()).filter((s) => s.name.startsWith(prefix));
  }

  /** Stop one automation's run (a pause, a delete, a revoked key). */
  async stop(id: string, reason: string): Promise<void> {
    this.halt(id, reason);
    const name = this.running.get(id);
    if (!name) return;
    this.wake();
    await this.stopSprite(name);
  }

  /** Lock and the automations' own budget: every automation Sprite that is running, at once. Returns how many. */
  async stopAll(reason: string): Promise<number> {
    for (const id of this.running.keys()) this.halt(id, reason);
    for (const hook of this.stopHooks) hook(reason);
    this.wake();
    const listed = await this.automationSprites().catch(() => []);
    const names = new Set([...this.running.values(), ...listed.filter((s) => s.status === 'running').map((s) => s.name)]);
    const stopped = (await Promise.all([...names].map((n) => this.stopSprite(n)))).filter(Boolean).length;
    this.host.audit('automations-stopped', { reason, sprites: stopped });
    return stopped;
  }

  /** Delete an automation's Sprite. */
  async destroy(id: string): Promise<void> {
    if (this.running.has(id)) this.deleted.add(id);
    await this.stop(id, 'deleted');
    await this.removeSprite(automationSpriteName(this.o.stack, id));
  }

  private async removeSprite(name: string): Promise<void> {
    await this.o.api.destroySprite(name).catch((err: unknown) => {
      if (!isNotFound(err)) throw err;
    });
    delete this.file.state.sprites[name];
    this.file.save();
  }

  /** Every minute: a Sprite running with no run behind it is stopped (a host restart, a failed stop), and the budget is read. */
  async sweep(): Promise<void> {
    if (!automationsListed(hostListsOf(this.host.opts)) || Object.keys(this.file.state.sprites).length === 0) return;
    // Asked again before each stop: a run may have started since the list, or during the last stop.
    const busy = (name: string) => [...this.running.values()].includes(name);
    for (const s of await this.automationSprites()) if (s.status === 'running' && !busy(s.name)) await this.stopSprite(s.name);
    await this.budget.read();
  }
}

const runners = new WeakMap<CloudHost, AutomationSandboxes>();

/** The host's automation runner, or null: not on Sprites, not deployed for automations, or the feature is off. */
export const automationsOf = (host: CloudHost): AutomationSandboxes | null => runners.get(host) ?? null;

export function startAutomations(host: CloudHost, opts: AutomationSandboxOptions): AutomationSandboxes | null {
  if (!automationsListed(hostListsOf(host.opts))) return null;
  const runner = new AutomationSandboxes(host, opts);
  runners.set(host, runner);
  runner.start();
  return runner;
}
