/**
 * The owner Mac's side of who fires a cloud automation
 * (docs/system/cloud-automations-claims.md): its own beat to the cloud host,
 * the claim before each firing, and what to do when nothing answers.
 *
 * **The Mac has first claim while it is heard.** With no answer it fires an
 * automation that is safe to run twice, or one it knows the cloud never took;
 * any other it holds.
 */
import { randomBytes } from 'node:crypto';
import type { GateAnswer, GateRun, ScheduleGate } from '../../orchestrator/schedule-gate.js';
import type { Stamp } from '../lead/fence.js';
import type { LeadStopReason } from '../lead/wire.js';
import { MacRunLedger } from './mac-ledger.js';
import type { ClaimedAutomation } from './types.js';
import { AUTOMATION_TIMES, automationReplyType, type AutomationReply, type AutomationTimes } from './wire.js';

export type MacBeatDeps = {
  dir: () => string;
  /** The automations that are ready to run in the cloud. */
  grants: () => ClaimedAutomation[];
  /** Whether this app claims prompt automations before it fires them; said on every message. */
  prompts?: () => boolean;
  /** The approved cloud host, or null. */
  host: () => string | null;
  /** The owner session, while open: whether the host lists `AUTOMATIONS_FEATURE`. */
  session: () => { listed: boolean } | null;
  request: (message: Record<string, unknown>, replyTypes: string[], timeoutMs: number) => Promise<AutomationReply | 'held'>;
  /** This Mac reaches the relay, and it says the host is not on it. */
  hostGone: () => boolean;
  /** The same, asked of the relay again. */
  confirmGone: () => Promise<boolean>;
  /** A firing time moved: set the timers again. */
  changed: () => void;
  /** End every running command: the app is quitting. */
  stopRuns: () => void;
  times?: Partial<AutomationTimes>;
  now?: () => Stamp;
};

/** A firing time as the host last gave it, on this Mac's clock; `absent`: the host does not have it. */
type View = { due: number | null; at: number } | 'absent';
type Live = { cut: AbortController; until: number; slept: boolean };

const BEAT_WAIT_MS = 10_000;
const STOP_WAIT_MS = 3000;
/** A longer gap between ticks was a sleep this process was not told of. */
const SLEPT_GAP_MS = 20_000;
/** A due time this close is now, as the command runner's timer has it. */
const NOW_SLACK_MS = 1000;
const POLL_MS = 250;

const pause = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));

/** `work`, or null once `ms` has passed: nothing here waits for ever. */
function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms));
    void work.then(
      (value) => (clearTimeout(timer), resolve(value)),
      () => (clearTimeout(timer), resolve(null)),
    );
  });
}

export class MacAutomationBeat implements ScheduleGate {
  private readonly ledger: MacRunLedger;
  private readonly times: AutomationTimes;
  private seq = 0;
  /** Answers to messages up to this one are from before a sleep: they say nothing now. */
  private staleThrough = 0;
  private readonly views = new Map<string, View>();
  /** By automation: the first message whose answer knows of its newest run. */
  private readonly startedAt = new Map<string, number>();
  private readonly held = new Map<string, number>();
  /** Held because the cloud did not answer. Cleared by any answer. */
  private readonly unanswered = new Set<string>();
  private readonly live = new Map<string, Live>();
  /** By automation: the run id asked for an occurrence and not yet refused or started. A retry is the same run. */
  private readonly asked = new Map<string, { due: number; run: string }>();
  /** How many sleeps this process has seen. */
  private sleeps = 0;
  /** The last answer since this app started or woke, and who held each automation then. */
  private answered: { wall: number; holders: Map<string, 'mac' | 'cloud' | null> } | null = null;
  private goneAt: number | null = null;
  private ticked: number;
  private lastBeat = Number.NEGATIVE_INFINITY;
  private beating: Promise<void> | null = null;
  private again = false;
  private asleep = false;
  private stopping = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly deps: MacBeatDeps,
    boot?: string,
  ) {
    this.times = { ...AUTOMATION_TIMES, ...deps.times };
    this.ledger = new MacRunLedger(deps.dir, boot);
    this.ticked = this.now().wall;
  }

  private now(): Stamp {
    return this.deps.now?.() ?? { wall: Date.now(), mono: performance.now() };
  }

  start(tickMs = 1000): void {
    if (this.timer || tickMs <= 0) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), tickMs);
    this.timer.unref?.();
  }

  private grants(): ClaimedAutomation[] {
    try {
      return this.deps.grants();
    } catch {
      return [];
    }
  }

  private grant(id: string): ClaimedAutomation | undefined {
    return this.grants().find((g) => g.id === id);
  }

  gates(id: string): boolean {
    return this.ledger.listed && this.deps.host() !== null && this.grant(id) !== undefined;
  }

  dueAt(id: string, own: number): number {
    const view = this.views.get(id);
    const at = view && view !== 'absent' ? (view.due === null ? Number.NaN : view.at) : own;
    const held = this.held.get(id) ?? 0;
    return Number.isNaN(at) || held <= this.now().wall ? at : Math.max(at, held);
  }

  waiting(id: string): boolean {
    return this.unanswered.has(id) && this.gates(id);
  }

  /** Before firing. Waits `claimWaitMs` at most, a fresh answer after a launch or a wake included. */
  async claim(id: string, { manual }: { manual: boolean }): Promise<GateAnswer> {
    // Run now is the person at this Mac: a sleep notice with no resume after it does not hold that back.
    if (manual && this.asleep) void this.wake();
    const epoch = this.noticeSleep();
    const safe = this.grant(id)?.safeToRunTwice === true;
    const began = this.now();
    const deadline = began.mono + this.times.claimWaitMs;
    if (!manual) await this.fresh(id, deadline);
    if (this.stopping) return {};
    if (this.sleptSince(epoch)) return this.afterSleep(id);
    const view = this.views.get(id);
    const known = view && view !== 'absent' ? view : null;
    if (!manual && known) {
      if (known.due === null) return this.later(id, { skip: true });
      // Not yet by the host's clock: its timer is set to that.
      if (known.at > this.now().wall + NOW_SLACK_MS) return {};
    }
    const due = manual ? null : (known?.due ?? null);
    const before = this.asked.get(id);
    const run = before && before.due === due ? before.run : randomBytes(12).toString('hex');
    // Without the host's time there is no occurrence to name, only for Run now.
    if ((manual || view) && this.deps.session()?.listed) {
      const sent = this.now().wall;
      if (due !== null) this.asked.set(id, { due, run });
      const { reply, seq } = await this.ask({ type: 'automation-claim', run, id, due }, deadline - this.now().mono);
      if (this.stopping) return {};
      // A grant not started is dropped by the host: it is the cloud's to fire.
      if (this.sleptSince(epoch)) return this.afterSleep(id);
      if (reply?.claim?.granted) {
        const granted = this.begin({ run, id, due, manual }, began.wall, seq);
        this.take(reply, seq, sent);
        return { run: granted };
      }
      if (reply?.claim) {
        if (this.asked.get(id)?.run === run) this.asked.delete(id);
        this.take(reply, seq, sent);
        return this.later(id, reply.claim.why === 'taken' ? { skip: true } : {});
      }
    }
    const dueLocal = manual || !known ? this.now().wall : known.at;
    const fire = safe || (await this.knowsCloudDidNotTake(id, dueLocal));
    if (this.sleptSince(epoch)) return this.afterSleep(id);
    if (fire) return { run: this.begin({ run, id, due, manual }, began.wall, this.seq + 1) };
    this.unanswered.add(id);
    return this.later(id, { waiting: true });
  }

  /** A gap between ticks was a sleep this process was not told of. */
  private noticeSleep(): number {
    const now = this.now().wall;
    const gap = now - this.ticked;
    this.ticked = now;
    if (gap >= SLEPT_GAP_MS) this.forget();
    return this.sleeps;
  }

  private sleptSince(epoch: number): boolean {
    return this.noticeSleep() !== epoch || this.asleep;
  }

  /** Nothing starts: asked again at once after the wake, and later while still going to sleep. */
  private afterSleep(id: string): GateAnswer {
    return this.asleep ? this.later(id, {}) : {};
  }

  private later(id: string, answer: GateAnswer): GateAnswer {
    this.held.set(id, this.now().wall + this.times.retryMs);
    return answer;
  }

  /** Wait, until `deadline`, for the host to have spoken of `id` since this app started or woke. */
  private async fresh(id: string, deadline: number): Promise<void> {
    while (!this.views.has(id) && !this.stopping) {
      const left = deadline - this.now().mono;
      if (left <= 0) return;
      this.watchHost();
      // The host left the relay after answering: there is nothing to wait for.
      if (this.goneAt !== null && this.answered) return;
      await within(this.beat(), left);
      if (!this.views.has(id)) await pause(Math.min(POLL_MS, left));
    }
  }

  /** The record of a run this Mac starts, on disk and in the next beat before anything slow happens. */
  private begin(row: { run: string; id: string; due: number | null; manual: boolean }, claimedAt: number, seq: number): GateRun {
    this.ledger.start(row, this.now().wall);
    this.unanswered.delete(row.id);
    if (this.asked.get(row.id)?.run === row.run) this.asked.delete(row.id);
    this.views.delete(row.id);
    this.held.delete(row.id);
    this.startedAt.set(row.id, seq);
    const cut = new AbortController();
    this.live.set(row.run, { cut, until: claimedAt + (this.grant(row.id)?.runLimitMs ?? this.times.runLimitMs), slept: false });
    void this.beat();
    return {
      ended: cut.signal,
      done: (counted) => {
        if (!this.live.delete(row.run)) return;
        this.ledger.end(row.run, counted ? 'counted' : 'failed');
        void this.beat();
      },
    };
  }

  /**
   * The host is away and this Mac knows the cloud never took over: the last
   * answer said the Mac leads, nothing slept or restarted since, and the relay
   * reported the host gone before it could have taken this occurrence.
   */
  private async knowsCloudDidNotTake(id: string, dueLocal: number): Promise<boolean> {
    this.watchHost();
    if (!this.answered || this.answered.holders.get(id) === 'cloud' || this.goneAt === null) return false;
    if (this.goneAt - this.answered.wall >= this.times.silentMs) return false;
    // Overdue long enough before the host left for it to have claimed it as missed.
    if (dueLocal + this.times.missedAfterMs <= this.goneAt) return false;
    return this.deps.confirmGone();
  }

  private watchHost(): void {
    if (this.deps.hostGone()) this.goneAt ??= this.now().wall;
    else if (this.goneAt !== null) {
      // The host is back, or this Mac lost the relay: what it knew is old.
      this.goneAt = null;
      this.answered = null;
    }
  }

  private async ask(message: Record<string, unknown>, waitMs: number): Promise<{ reply: AutomationReply | null; seq: number }> {
    const seq = ++this.seq;
    const boot = this.ledger.boot;
    if (waitMs <= 0) return { reply: null, seq };
    const said = this.deps.prompts?.() ? { ...message, prompts: true } : message;
    const reply = await within(this.deps.request({ ...said, boot, seq }, [automationReplyType(boot, seq), 'held'], waitMs), waitMs);
    // A held host fires nothing and answers nothing: that is no answer.
    return { reply: reply === 'held' ? null : reply, seq };
  }

  /** One beat, or another straight after the one going. */
  beat(): Promise<void> {
    if (this.beating) {
      this.again = true;
      return this.beating;
    }
    this.beating = this.sendBeat()
      .catch(() => undefined)
      .finally(() => {
        this.beating = null;
        if (this.again) {
          this.again = false;
          void this.beat();
        }
      });
    return this.beating;
  }

  private async sendBeat(): Promise<void> {
    if (this.stopping || this.asleep) return;
    const session = this.deps.session();
    if (!session || this.deps.host() === null) return;
    this.ledger.setListed(session.listed);
    if (!session.listed || (!this.ledger.pending && this.grants().length === 0)) return;
    this.lastBeat = this.now().mono;
    const sent = this.now().wall;
    const { reply, seq } = await this.ask({ type: 'automation-beat', runs: this.ledger.reports(sent) }, BEAT_WAIT_MS);
    if (reply && !this.stopping && seq > this.staleThrough) this.take(reply, seq, sent);
  }

  private take(reply: AutomationReply, seq: number, sent: number): void {
    this.answered = { wall: sent, holders: new Map(reply.automations.map((a) => [a.id, a.holder])) };
    this.unanswered.clear();
    let moved = false;
    for (const { id } of this.grants()) {
      if (seq < (this.startedAt.get(id) ?? 0)) continue;
      const row = reply.automations.find((a) => a.id === id);
      const next: View = row ? { due: row.due, at: row.in === null ? Number.NaN : this.now().wall + row.in } : 'absent';
      const prev = this.views.get(id);
      this.views.set(id, next);
      if (!prev || prev === 'absent' || next === 'absent') moved ||= prev !== next;
      else moved ||= (prev.due === null) !== (next.due === null) || Math.abs(prev.at - next.at) > 2 * NOW_SLACK_MS;
    }
    // A run whose claim ended while this Mac slept is ended, not resumed.
    for (const { run, state } of reply.runs) {
      const live = state === 'ended' ? this.live.get(run) : undefined;
      if (live?.slept) live.cut.abort('limit');
    }
    this.ledger.drop(new Set(reply.runs.filter((r) => r.state === 'done').map((r) => r.run)));
    if (moved) this.deps.changed();
  }

  /** Once a second. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    this.noticeSleep();
    const now = this.now();
    this.watchHost();
    this.endOverdue();
    const session = this.deps.session();
    // No host has ever listed the feature: nothing to do, and nothing to read.
    if (!this.ledger.listed && !session?.listed) return;
    if (this.deps.host() === null) return this.ledger.setListed(false);
    if (session) this.ledger.setListed(session.listed);
    if (!this.asleep && now.mono - this.lastBeat >= this.times.beatMs) await this.beat();
  }

  private endOverdue(): void {
    const now = this.now().wall;
    for (const live of this.live.values()) if (now >= live.until) live.cut.abort('limit');
  }

  /** A sleep: nothing heard before it says anything now. */
  private forget(): void {
    this.views.clear();
    this.held.clear();
    this.answered = null;
    this.goneAt = null;
    this.sleeps += 1;
    for (const live of this.live.values()) live.slept = true;
    // With no feature listed there is no gate, and the runner's timers are left as they are.
    if (this.ledger.listed) this.deps.changed();
  }

  /** The host took the automation feature away, or forgot this Mac: nothing asks first any more. */
  forgot(): void {
    const listed = this.ledger.listed;
    this.ledger.setListed(false);
    this.views.clear();
    this.held.clear();
    this.unanswered.clear();
    this.answered = null;
    if (listed) this.deps.changed();
  }

  /** Whether a quit or a sleep has something to say first. */
  active(): boolean {
    return this.deps.host() !== null && this.deps.session()?.listed === true && (this.ledger.pending > 0 || this.grants().length > 0);
  }

  private async tell(reason: LeadStopReason): Promise<void> {
    if (!this.active()) return;
    await this.ask({ type: 'automation-stopped', reason, runs: this.ledger.reports(this.now().wall) }, STOP_WAIT_MS);
  }

  async sleep(): Promise<void> {
    this.asleep = true;
    this.sleeps += 1;
    this.staleThrough = this.seq;
    this.answered = null;
    for (const live of this.live.values()) live.slept = true;
    await this.tell('sleep');
  }

  async wake(): Promise<void> {
    this.asleep = false;
    this.ticked = this.now().wall;
    this.forget();
    this.endOverdue();
    await this.beat();
  }

  /** The app is quitting: its commands end first, so none runs on once the host hears it may fire. */
  async quit(reason: 'quit' | 'restart'): Promise<void> {
    if (this.stopping) return;
    const active = this.active();
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (!active) return;
    this.deps.stopRuns();
    for (const run of this.live.keys()) this.ledger.end(run, 'unknown');
    this.live.clear();
    await this.tell(reason);
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
