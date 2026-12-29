/**
 * A Mac and a cloud host on one fake clock, for counting who fires each
 * occurrence (docs/system/cloud-automations-claims.md). Real command runner,
 * Mac beat and host claims; the links between them, and the command itself,
 * are stand-ins. Needs `vi.useFakeTimers()`.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  commitCommandAutomation,
  fireCommandAutomation,
  armCommandAutomations,
  prepareCommandAutomation,
  setCommandRunHooks,
  stopCommandRuns,
} from '../../orchestrator/command-runner.js';
import type { runCommandAttempt } from '../../orchestrator/command-exec.js';
import { setScheduleGate } from '../../orchestrator/schedule-gate.js';
import { getCommandAutomation } from '../../store/command-automations.js';
import { setCommandSealKey } from '../../store/command-definition.js';
import { claimDesktopHost, releaseDesktopHost } from '../../store/desktop-host.js';
import type { ScheduleWhen } from '../../store/schedule-when.js';
import type { Thread } from '../../types/thread.js';
import { MacAutomationBeat } from '../automation/mac-beat.js';
import { zonedWhen } from '../automation/schedule-zone.js';
import type { AutomationGrant, AutomationRunResult } from '../automation/types.js';
import { parseAutomationReply } from '../automation/wire.js';
import { HostAutomationLead, type AutomationOutcome } from '../host/host-automation-lead.js';

export const MIN = 60_000;
export const SLOT = 5 * MIN;
/** Half a minute past a slot, so the first occurrence is four and a half minutes off. */
const T0 = Date.UTC(2027, 0, 4, 12, 0, 30);

export type Side = 'mac' | 'cloud';

const never = <T>() => new Promise<T>(() => undefined);
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export class AutomationWorld {
  readonly dir = mkdtempSync(join(tmpdir(), 'sb-fires-'));
  /** The links, each way they can break. */
  hostOnRelay = true;
  macOnRelay = true;
  macPath = true;
  hostAlive = true;
  /** False: the host restarted and is in hold. */
  hostServing = true;
  /** Claim messages that never arrive, and replies to them that never come back. */
  loseClaims = 0;
  loseReplies = 0;
  /** How long a claim's answer takes to come back. */
  claimDelayMs = 0;
  /** The relay has not yet noticed that the host is off it. */
  unnoticed = false;
  /** The grant is sent without the Mac's time zone on its clock schedule. */
  noZone = false;
  /** How long a command takes; `null`: it never ends by itself. */
  macRunMs: number | null = 2000;
  cloudRunMs: number | null = 0;
  runsFail = false;
  safeToRunTwice = true;
  ready = true;

  readonly fires: Array<{ side: Side; at: number }> = [];
  readonly outcomes: AutomationOutcome[] = [];
  readonly audited: string[] = [];
  /** Cloud claims as they were on disk when each cloud run started. */
  readonly diskAtStart: string[] = [];
  /** Commands on this Mac that were stopped before they ended. */
  stopped = 0;
  claimsSent = 0;
  hostFile: string | null = null;
  host!: HostAutomationLead;
  beat: MacAutomationBeat | null = null;
  id = '';
  private when!: ScheduleWhen;
  private boots = 0;
  private hosts = 0;

  constructor(opts: { safeToRunTwice?: boolean; when?: ScheduleWhen } = {}) {
    vi.setSystemTime(T0);
    vi.stubEnv('SIDEBOARD_APP_DATA', join(this.dir, 'app-data'));
    this.safeToRunTwice = opts.safeToRunTwice ?? true;
    setCommandSealKey(randomBytes(32));
    const chat = { id: 'chat-1', title: 'Reports', status: 'idle', repoPath: this.dir, worktreePath: this.dir } as Thread;
    setCommandRunHooks({
      findThread: (id) => (id === chat.id ? chat : null),
      send: async () => undefined,
      env: async () => ({}),
      attempt: this.attempt,
    });
    claimDesktopHost();
    writeFileSync(join(this.dir, 'check.sh'), 'echo OK\n');
    this.when = opts.when ?? { kind: 'cron', expr: '*/5 * * * *' };
    const row = commitCommandAutomation(prepareCommandAutomation({ command: 'sh check.sh', cwd: this.dir, threadId: chat.id, when: this.when }));
    this.id = row.id;
    this.restartHost();
    this.startMac();
  }

  private readonly attempt: typeof runCommandAttempt = (opts) => {
    this.fires.push({ side: 'mac', at: Date.now() });
    return new Promise((resolve) => {
      const status = this.runsFail ? 'exit1' : 'exit0';
      const end = (cut: boolean) => resolve({ status: cut ? 'signal' : status, ok: !cut && !this.runsFail, quiet: !cut && !this.runsFail, output: cut ? '' : 'OK' });
      const timer = this.macRunMs === null ? null : setTimeout(() => end(false), this.macRunMs);
      opts.signal?.addEventListener(
        'abort',
        () => {
          this.stopped += 1;
          if (timer) clearTimeout(timer);
          end(true);
        },
        { once: true },
      );
    });
  };

  grant(): AutomationGrant {
    const when = this.noZone ? this.when : zonedWhen(this.when);
    return { id: this.id, when, safeToRunTwice: this.safeToRunTwice } as AutomationGrant;
  }

  restartHost(): void {
    const generation = ++this.hosts;
    this.host = new HostAutomationLead({
      grants: () => [this.grant()],
      load: () => (this.hostFile ? wire(JSON.parse(this.hostFile)) : null),
      save: (file) => {
        if (generation === this.hosts) this.hostFile = JSON.stringify(file);
      },
      run: async () => {
        this.fires.push({ side: 'cloud', at: Date.now() });
        this.diskAtStart.push(this.hostFile ?? '');
        if (this.cloudRunMs === null) return never<AutomationRunResult>();
        if (this.cloudRunMs) await new Promise((resolve) => setTimeout(resolve, this.cloudRunMs!));
        return { attempts: [], notifications: [], quiet: true, counted: !this.runsFail, refused: [], state: null };
      },
      ended: (outcome) => this.outcomes.push(outcome),
      now: () => Date.now(),
      audit: (event) => this.audited.push(event),
    });
  }

  private linked(): boolean {
    return this.macOnRelay && this.hostOnRelay && this.hostAlive;
  }

  private hostGone(): boolean {
    return this.macOnRelay && !this.unnoticed && !(this.hostOnRelay && this.hostAlive);
  }

  /** The app starts (again): a new beat, and the timers set as at launch. */
  startMac(): void {
    const beat = new MacAutomationBeat(
      {
        dir: () => join(this.dir, 'cloud'),
        grants: () => (this.ready ? [this.grant()] : []),
        host: () => 'entry',
        session: () => (this.linked() ? { listed: true } : null),
        request: async (message) => {
          if (!this.linked() || !this.macPath) return never();
          if (message.type === 'automation-claim') {
            this.claimsSent += 1;
            if (this.loseClaims > 0 && this.loseClaims--) return never();
          }
          if (!this.hostServing) return 'held';
          const reply = message.type === 'automation-claim' ? this.host.claim(wire(message)) : this.host.hear(wire(message));
          if (message.type === 'automation-claim' && this.loseReplies > 0 && this.loseReplies--) return never();
          if (message.type === 'automation-claim' && this.claimDelayMs) await new Promise((resolve) => setTimeout(resolve, this.claimDelayMs));
          return parseAutomationReply(wire(reply));
        },
        hostGone: () => this.hostGone(),
        confirmGone: async () => this.hostGone(),
        changed: () => armCommandAutomations(),
        stopRuns: () => stopCommandRuns(),
        now: () => ({ wall: Date.now(), mono: Date.now() }),
      },
      `boot-${++this.boots}`,
    );
    this.beat = beat;
    setScheduleGate(beat);
    beat.start();
    armCommandAutomations();
  }

  /** The app is gone without a word: a crash, or the power. */
  killMac(): void {
    this.beat?.stop();
    this.beat = null;
    stopCommandRuns();
    setScheduleGate(null);
  }

  async quitMac(reason: 'quit' | 'restart' = 'quit'): Promise<void> {
    const done = this.beat!.quit(reason);
    await vi.advanceTimersByTimeAsync(0);
    await done;
    stopCommandRuns();
    setScheduleGate(null);
    this.beat = null;
  }

  async runNow(): Promise<void> {
    // Held for the cloud, it says so by rejecting (fires-once.test.ts looks at that).
    void fireCommandAutomation(this.id).catch(() => undefined);
    await this.advance(1000);
  }

  row() {
    return getCommandAutomation(this.id)!;
  }

  private tickHost(): void {
    if (this.hostAlive) this.host.tick(1000, this.hostServing, this.hostOnRelay);
  }

  async advance(ms: number): Promise<void> {
    for (let at = 0; at < ms; at += 1000) {
      await vi.advanceTimersByTimeAsync(1000);
      this.tickHost();
    }
  }

  /** To `offset` after the start of the `n`th occurrence's slot (the first is 1). */
  async until(n: number, offset = 0): Promise<void> {
    await this.advance(this.slotAt(n) + offset - Date.now());
  }

  /** The Mac sleeps: its notice goes, then none of its timers run while the clock and the host go on. */
  async sleepMac(ms: number): Promise<void> {
    const told = this.beat!.sleep();
    await vi.advanceTimersByTimeAsync(0);
    await told;
    for (let at = 0; at < ms; at += 1000) {
      vi.setSystemTime(Date.now() + 1000);
      this.tickHost();
      await vi.advanceTimersByTimeAsync(0);
    }
  }

  async wakeMac(): Promise<void> {
    void this.beat!.wake();
    await this.advance(1000);
  }

  slotAt(n: number): number {
    return Math.floor(T0 / SLOT) * SLOT + n * SLOT;
  }

  /** Who fired each of the occurrences `from`..`to`, sorted. */
  fired(from: number, to: number): Side[][] {
    return Array.from({ length: to - from + 1 }, (_, i) => {
      const start = this.slotAt(from + i);
      // A timer may fire up to a second early.
      return this.fires.filter((f) => f.at >= start - 1000 && f.at < start + SLOT - 1000).map((f) => f.side).sort();
    });
  }

  close(): void {
    this.killMac();
    releaseDesktopHost();
    setCommandRunHooks(null);
    setCommandSealKey(null);
    vi.unstubAllEnvs();
    rmSync(this.dir, { recursive: true, force: true });
  }
}
