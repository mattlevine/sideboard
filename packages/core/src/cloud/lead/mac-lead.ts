import { randomBytes } from 'node:crypto';
import { pidStartedAt } from '../../orchestrator/agent-pid.js';
import type { OrchestratorEvent, Thread } from '../../types/thread.js';
import { chatsIn, claimOf, isMacOnlyTool, readyForAsk, servedByThisMac, type Claim } from './eligibility.js';
import { elapsedSince, type FenceWorkspace, type Stamp } from './fence.js';
import { fenceKey, leadHold, pausedNow, pausedPath, readFence, updateFence, type FenceEntry, type FenceFile } from './fence-file.js';
import { systemProcessOps, type ProcessOps, type ProcRef } from './process-tree.js';
import { LeadNotes, leadViews } from './lead-views.js';
import { cutOffTurns, quitWhy } from './cut-off.js';
import { liftFence } from './lift-fence.js';
import { PausedResume } from './paused-resume.js';
import { Reach } from './reach.js';
import { endPaused, recoverFence } from './recover.js';
import { leadCommand, type Armed, type LeadTurns, type LeadView, type MacLeadDeps } from './mac-lead-types.js';
import type { Watchdog } from './watchdog-client.js';
import { LEAD_TIMES, type LeadRow, type LeadStopReason, type LeadTimes } from './wire.js';

/**
 * The owner Mac's side of who leads (docs/system/self-hosted-cloud.md §25.3,
 * F11). It tells the cloud host what runs here (a beat every 15 s and on any
 * change), arms the watchdog for the workspaces the host could continue, and
 * acts on the answer: resume on the same leader number, or end the turn and
 * leave the work to the cloud.
 *
 * **A workspace is fenced before the host can take it over.** It is armed in
 * the watchdog before the beat that lists it goes, and stays armed until a
 * later beat without it has been answered.
 */

export type { LeadTurns, LeadView, MacLeadDeps };

const QUIT_WAIT_MS = 3000;
/** A host from before F11 refuses every beat: ask it again this much later, not every 15 s. */
const OLD_HOST_MS = 3_600_000;
const RETURN_AFTER_MS = 30_000;

export class MacLead {
  private readonly boot = randomBytes(12).toString('hex');
  private readonly times: LeadTimes;
  private readonly ops: ProcessOps;
  private watchdog: Watchdog | null = null;
  private launching: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seq = 0;
  /** Answers to beats up to this one are from before a sleep or a quit: they move nothing. */
  private staleThrough = 0;
  private rows = new Map<string, LeadRow>();
  /** Armed as the host last confirmed it, and as sent in beats not yet answered. */
  private acked: Armed = new Map();
  private readonly unanswered = new Map<number, Armed>();
  private readonly macOnly = new Set<string>();
  /** When each chat's turn began, by this Mac's clock. */
  private readonly began = new Map<string, number>();
  private readonly notes = new LeadNotes(() => this.now().wall);
  /** Paused checkouts the cloud leads and has not started: they stay fenced here until it does, or gives them back. */
  private readonly starting = new Set<string>();
  private readonly pausedResume = new PausedResume();
  private readonly roots = new Map<string, ProcRef & { path: string }>();
  private beating = false;
  private lastBeat = 0;
  private lastSignature = '';
  private sentArm = '';
  private lastPaused = '';
  private asleep = false;
  private stopping = false;
  private quietUntil = 0;
  private readonly reach: Reach;

  constructor(private readonly deps: MacLeadDeps) {
    this.times = deps.times ?? LEAD_TIMES;
    this.ops = deps.ops ?? systemProcessOps;
    this.reach = new Reach(() => this.now(), this.times.settleMs);
  }

  private now(): Stamp {
    return this.deps.now?.() ?? { wall: Date.now(), mono: performance.now() };
  }

  start(tickMs = 1000): void {
    recoverFence(this.ops, this.deps.dir(), Boolean(this.deps.host()));
    if (tickMs > 0) {
      this.timer = setInterval(() => void this.tick().catch(() => undefined), tickMs);
      this.timer.unref?.();
    }
  }

  /** Started once the host says it could continue something: with no takeover there is nothing to fence. */
  private ensureWatchdog(): Promise<void> | null {
    if (this.watchdog || this.stopping || ![...this.rows.values()].some((r) => r.armable || r.queued)) return null;
    this.launching ??= this.launch().finally(() => (this.launching = null));
    return this.launching;
  }

  private async launch(): Promise<void> {
    const state = (paused: Record<string, unknown>) => {
      const signature = Object.keys(paused).join('\n');
      if (signature === this.lastPaused) return;
      this.lastPaused = signature;
      this.deps.changed?.();
    };
    const watchdog = await this.deps.startWatchdog({ state, died: () => this.watchdogDied() });
    this.watchdog = watchdog;
    this.sentArm = '';
    watchdog.send({ t: 'init', protect: [process.pid], pauseAfterMs: this.times.pauseAfterMs, file: pausedPath(this.deps.dir()) });
    updateFence((file) => {
      file.app = { pid: process.pid, started: pidStartedAt(process.pid) };
      file.watchdog = watchdog.pid ? { pid: watchdog.pid, started: pidStartedAt(watchdog.pid) } : null;
    }, this.deps.dir());
  }

  /** Watch the turns for tools only this Mac has, and for when each began. */
  onEvent(event: OrchestratorEvent): void {
    if (event.type === 'turn_started') {
      this.macOnly.delete(event.threadId);
      this.began.set(event.threadId, this.now().wall);
      const path = this.deps.threads().find((t) => t.id === event.threadId)?.worktreePath;
      if (path) this.notes.started(path);
    }
    if (event.type === 'turn_output' && event.event.type === 'tool_use' && isMacOnlyTool(event.event.name)) this.macOnly.add(event.threadId);
  }

  /** Null until the mirror list is built: until then an empty one would not mean that nothing is here. */
  private claims(threads: Thread[]): Claim[] | null {
    const listed = this.deps.mirrored();
    if (!listed) return null;
    // An empty list disarms nothing: what is fenced is still claimed, and the host says whether it can continue it.
    const mirrored = listed.length ? listed : Object.values(readFence(this.deps.dir()).workspaces).map(({ id, path }) => ({ id, path }));
    const localModel = servedByThisMac();
    return mirrored.map((w) => claimOf(w, threads, { ownTurn: this.deps.turns.own, usedMacOnly: (id) => this.macOnly.has(id), localModel }));
  }

  /** What the next beat would arm: the host could continue it and nothing here holds it back. */
  private armable(claims: Claim[], fence: FenceFile): Armed {
    const out: Armed = new Map();
    for (const c of claims) {
      const row = this.rows.get(c.id);
      const key = fenceKey(c.path);
      const state = fence.workspaces[key]?.state;
      // Paused while the cloud starts it: still fenced, on the number it was paused under.
      if (this.starting.has(key) && state === 'armed') {
        out.set(key, { id: c.id, epoch: fence.workspaces[key]!.epoch, path: c.path });
        continue;
      }
      // A queued one is fenced like any other: the cloud may take it the moment a slot frees.
      if (c.stays || !(row?.armable || row?.queued) || row.leader !== 'mac' || state === 'kept' || state === 'cloud') continue;
      // Not while the cloud holds only an earlier turn's files.
      if (!this.filesCurrent(c.id, c.running)) continue;
      if (!this.watchdog?.alive()) continue;
      out.set(key, { id: c.id, epoch: row.epoch, path: c.path, ...readyForAsk(c, this.deps.idleFilesAt?.(c.id, c.chats)) });
    }
    return out;
  }

  private filesCurrent(id: string, running: Thread[]): boolean {
    if (!this.deps.filesAt) return true;
    const at = this.deps.filesAt(id) ?? -1;
    return running.every((t) => at >= (this.began.get(t.id) ?? at));
  }

  /** Everything the host may believe armed, with its turns' processes. */
  private armWatchdog(fence: FenceFile): void {
    const all: Armed = new Map();
    for (const set of [this.acked, ...this.unanswered.values()]) for (const [key, value] of set) all.set(key, value);
    const workspaces: FenceWorkspace[] = [...all]
      .filter(([key]) => fence.workspaces[key]?.state !== 'kept')
      .map(([key, w]) => ({ key, epoch: w.epoch, path: w.path, roots: this.rootsOf(key) }));
    const signature = JSON.stringify(workspaces);
    // Also when an entry has been lifted since: the same set as was sent still has to be on record.
    if (signature === this.sentArm && workspaces.every((w) => fence.workspaces[w.key])) return;
    this.sentArm = signature;
    this.watchdog?.send({ t: 'arm', workspaces });
    updateFence((file) => {
      for (const w of workspaces) {
        const entry = file.workspaces[w.key];
        const id = all.get(w.key)!.id;
        if (!entry) file.workspaces[w.key] = { id, state: 'armed', epoch: w.epoch, path: w.path, roots: w.roots };
        else if (entry.state === 'armed') Object.assign(entry, { id, epoch: w.epoch, roots: w.roots });
      }
      for (const [key, entry] of Object.entries(file.workspaces)) if (entry.state === 'armed' && !all.has(key)) delete file.workspaces[key];
    }, this.deps.dir());
  }

  private rootsOf(key: string): ProcRef[] {
    return [...this.roots.values()].filter((r) => fenceKey(r.path) === key).map(({ pid, started }) => ({ pid, started }));
  }

  private trackRoots(threads: Thread[]): void {
    const paused = pausedNow(this.deps.dir());
    for (const t of threads) {
      const known = this.roots.get(t.id);
      if (t.status === 'running' && t.agentPid && t.worktreePath) {
        this.roots.set(t.id, { pid: t.agentPid, started: t.agentPidStartedAt ?? null, path: t.worktreePath });
      } else if (known) {
        // Stopped while paused: its commands in other process groups would stay frozen forever.
        if (paused[fenceKey(known.path)]) this.watchdog?.send({ t: 'end', refs: [{ pid: known.pid, started: known.started }] });
        this.roots.delete(t.id);
      }
    }
  }

  /** Once a second. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    this.reach.tick();
    this.watchdog?.tick();
    if (this.watchdog && !this.watchdog.alive()) return this.watchdogDied();
    if (!this.deps.host()) return this.clearFence();
    await this.ensureWatchdog()?.catch(() => undefined);
    const threads = this.deps.threads();
    this.trackRoots(threads);
    const fence = readFence(this.deps.dir());
    // The person kept working: the gate marked it, and the watchdog is told to let go.
    const paused = pausedNow(this.deps.dir());
    for (const [key, entry] of Object.entries(fence.workspaces)) if (entry.state === 'kept' && paused[key]) this.watchdog?.send({ t: 'keep', key });
    this.armWatchdog(fence);
    if (this.asleep) return;
    const claims = this.claims(threads);
    const signature = JSON.stringify(claims && [claims.map((c) => [c.id, c.stays, c.running.map((t) => t.id)]), [...this.armable(claims, fence)]]);
    // With nothing mirrored and nothing held, there is nothing to say.
    const idle = claims?.length === 0 && Object.keys(fence.workspaces).length === 0 && !this.fencing();
    const due = !idle && this.now().mono - this.lastBeat >= this.times.beatMs;
    if (due || signature !== this.lastSignature) {
      this.lastSignature = signature;
      await this.beat();
    }
  }

  /** One beat, and what its answer changes. */
  async beat(): Promise<void> {
    if (this.beating || this.stopping || this.asleep || this.now().mono < this.quietUntil) return;
    this.beating = true;
    this.lastBeat = this.now().mono;
    const sent = this.now();
    try {
      if (!this.deps.connected()) {
        // The relay says the host is not on it: it takes nothing over while cut off itself (§25.3).
        if (await this.deps.hostAway()) this.answered(sent);
        return this.reach.failed();
      }
      const claims = this.claims(this.deps.threads());
      if (!claims) return;
      const seq = ++this.seq;
      const fence = readFence(this.deps.dir());
      const armed = this.armable(claims, fence);
      this.unanswered.set(seq, armed);
      this.armWatchdog(fence); // before the host can hear of it
      const reply = await this.deps.request({ type: 'lead-beat', ...leadCommand(this.boot, claims, armed, seq) });
      if (this.stopping || seq <= this.staleThrough) return;
      if (reply === 'held') {
        this.unanswered.delete(seq);
        this.reach.answered();
        return this.answered(sent);
      }
      if (reply.rid !== `${this.boot}-${seq}`) return;
      this.reach.answered();
      this.apply(seq, sent, claims, reply.workspaces);
    } catch (err) {
      // A host from before F11 takes nothing over: nothing is fenced for it.
      if (err instanceof Error && err.message.includes('unknown:lead-')) {
        this.quietUntil = this.now().mono + OLD_HOST_MS;
        this.clearFence();
      } else this.reach.failed();
    } finally {
      this.beating = false;
    }
  }

  private answered(sent: Stamp): void {
    this.watchdog?.send({ t: 'answered', sentWall: sent.wall, ageMs: elapsedSince(this.now(), sent) });
    updateFence((file) => {
      file.answeredAt = sent.wall;
    }, this.deps.dir());
  }

  private apply(seq: number, sent: Stamp, claims: Claim[], rows: LeadRow[]): void {
    this.rows = new Map(rows.map((r) => [r.id, r]));
    this.acked = this.unanswered.get(seq) ?? this.acked;
    for (const key of [...this.unanswered.keys()]) if (key <= seq) this.unanswered.delete(key);
    this.answered(sent);
    const missing = (id: string) => (this.filesCurrent(id, claims.find((c) => c.id === id)!.running) ? null : 'this turn’s files have not reached your cloud yet');
    this.notes.heard(claims, this.rows, missing, (path) => this.acked.has(fenceKey(path)));
    const dir = this.deps.dir();
    const fence = readFence(dir);
    const claimed = new Set(claims.map((c) => fenceKey(c.path)));
    let unheld = false;
    for (const claim of claims) {
      const row = this.rows.get(claim.id);
      const key = fenceKey(claim.path);
      if (row?.leader === 'cloud') this.cloudLeads(key, claim.path, row, fence.workspaces[key]);
      else if (row) unheld = this.macLeads(key, claim.path, row, fence.workspaces[key]) || unheld;
    }
    // Workspaces that left the mirror list: the host drops its claim with this beat, unless the cloud already has them.
    for (const [key, entry] of Object.entries(fence.workspaces)) {
      if (claimed.has(key)) continue;
      const row = this.rows.get(entry.id);
      if (row?.leader === 'cloud') this.cloudLeads(key, entry.path, row, entry);
      else {
        this.watchdog?.send({ t: 'keep', key });
        updateFence((file) => void delete file.workspaces[key], dir);
        unheld = true;
      }
    }
    this.armWatchdog(readFence(dir));
    if (unheld) this.deps.turns.adopt();
    this.deps.changed?.();
    // Heard again for long enough: what the cloud leads comes back (between its turns, not within one).
    if (this.reach.heardFor() >= (this.times.returnAfterMs ?? RETURN_AFTER_MS)) for (const entry of Object.values(readFence(dir).workspaces)) void this.bringBack(entry.path, false);
  }

  private bringBack(path: string, now: boolean): Promise<void> | undefined {
    const entry = readFence(this.deps.dir()).workspaces[fenceKey(path)];
    const row = entry && this.rows.get(entry.id);
    if (row?.leader !== 'cloud' || (entry!.state !== 'cloud' && entry!.state !== 'kept')) return undefined;
    return this.deps.handback?.offer({ path, workspaceId: entry!.id, epoch: row.epoch, kept: entry!.state === 'kept', since: entry!.since ?? null, cut: entry!.threads ?? [], ...(now ? { now } : {}) });
  }

  /** "Stop cloud and bring it back": the cloud's turns are stopped, and the work comes back without waiting. */
  async takeBack(path: string): Promise<void> {
    const entry = readFence(this.deps.dir()).workspaces[fenceKey(path)];
    // Nothing heard since launch (a restart while offline): ask now, and say so rather than do nothing.
    const unheard = () => entry?.state === 'cloud' && !this.rows.has(entry.id);
    if (unheard()) await this.beat();
    if (unheard()) return this.deps.handback?.unreached(path);
    await this.bringBack(path, true);
  }

  private running(path: string): Thread[] {
    return chatsIn(this.deps.threads(), path).filter((t) => t.status === 'running');
  }

  /** End this Mac's turns in a checkout, saying why in each chat. */
  private cutOff(path: string, why: string): string[] {
    return cutOffTurns(this.deps.turns, this.running(path), why, this.now().wall);
  }

  private cloudLeads(key: string, path: string, row: LeadRow, entry: FenceEntry | undefined): void {
    // Kept working here while cut off: both ran, and both histories are kept.
    if (entry?.state === 'kept') return;
    // Not going there yet (a takeover still being tried): what is paused here waits, and goes on if the lead comes back.
    if (entry?.state === 'armed' && !row.started && pausedNow(this.deps.dir())[key]) return void this.starting.add(key);
    this.starting.delete(key);
    if (entry?.state !== 'cloud') {
      this.acked.delete(key);
      // Held first, so nothing starts between the stop and the record. `since`: when it took over, not when heard.
      const since = Math.min(row.since ?? Infinity, this.now().wall);
      updateFence((file) => void (file.workspaces[key] = { id: row.id, state: 'cloud', epoch: row.epoch, path, roots: [], since }), this.deps.dir());
      const threads = this.cutOff(path, 'your cloud took over while this Mac was out of reach');
      this.watchdog?.send({ t: 'release', key });
      updateFence((file) => void (file.workspaces[key] && (file.workspaces[key]!.threads = threads)), this.deps.dir());
    } else if (entry.epoch !== row.epoch) {
      updateFence((file) => void (file.workspaces[key] && (file.workspaces[key]!.epoch = row.epoch)), this.deps.dir());
    }
  }

  /** The host says this Mac leads. True when something held may now start. */
  private macLeads(key: string, path: string, row: LeadRow, entry: FenceEntry | undefined): boolean {
    this.starting.delete(key);
    const paused = pausedNow(this.deps.dir())[key];
    if (!paused) this.pausedResume.forget(key);
    else if (this.pausedResume.allows(key, paused.epoch, row)) this.watchdog?.send({ t: 'resume', key, epoch: paused.epoch });
    else {
      this.cutOff(path, 'your cloud led this workspace in between');
      this.watchdog?.send({ t: 'release', key });
    }
    if (!entry || entry.state === 'armed') return paused !== undefined;
    // Back from the cloud.
    return liftFence(this.deps, key, path, () => this.rows.get(row.id)?.leader === 'mac') || paused !== undefined;
  }

  private clearFence(): void {
    const dir = this.deps.dir();
    const entries = Object.keys(readFence(dir).workspaces);
    this.acked = new Map();
    this.unanswered.clear();
    this.starting.clear();
    this.pausedResume.forget();
    this.rows.clear();
    this.notes.clear();
    if (entries.length === 0) return;
    for (const key of entries) this.watchdog?.send({ t: 'keep', key });
    this.sentArm = '';
    updateFence((file) => void (file.workspaces = {}), dir);
    this.deps.turns.adopt();
    this.deps.changed?.();
  }

  /** The watchdog is gone: without it nothing would pause these turns, so they end now. */
  private watchdogDied(): void {
    if (this.stopping || !this.watchdog) return;
    this.watchdog.stop();
    this.watchdog = null;
    this.sentArm = '';
    const dir = this.deps.dir();
    const file = readFence(dir);
    for (const entry of Object.values(file.workspaces)) if (entry.state === 'armed') this.cutOff(entry.path, 'the watchdog that fences this Mac stopped');
    this.acked = new Map();
    this.unanswered.clear();
    // The cloud may have taken one over, its answer still on the way: as after a restart, nothing
    // starts there until the host says who leads. Held first, before the pause record goes.
    updateFence((f) => {
      for (const entry of Object.values(f.workspaces)) if (entry.state === 'armed') Object.assign(entry, { state: 'unconfirmed', roots: [] });
    }, dir);
    endPaused(this.ops, dir);
    void this.ensureWatchdog()?.catch(() => undefined);
  }

  /** Whether a quit or a sleep has something to do first. */
  fencing(): boolean {
    return this.acked.size > 0 || [...this.unanswered.values()].some((m) => m.size > 0);
  }

  private async tell(reason: LeadStopReason, claims: Claim[], armed: Armed): Promise<void> {
    if (!this.deps.connected()) return;
    const seq = ++this.seq;
    this.staleThrough = seq;
    await Promise.race([
      this.deps.request({ type: 'lead-stopped', reason, ...leadCommand(this.boot, claims, armed, seq) }).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, QUIT_WAIT_MS).unref?.()),
    ]);
  }

  /** The sleep notice: pause at once, then say so. */
  async sleep(): Promise<void> {
    this.asleep = true;
    this.staleThrough = this.seq;
    this.reach.restart();
    if (!this.fencing()) return;
    this.watchdog?.send({ t: 'sleep' });
    const claims = this.claims(this.deps.threads());
    if (claims) await this.tell('sleep', claims, this.armable(claims, readFence(this.deps.dir())));
  }

  /** Awake again: a heartbeat first, and only its answer resumes anything. */
  async wake(): Promise<void> {
    this.asleep = false;
    this.reach.restart();
    await this.beat();
  }

  /**
   * The app is quitting. A quit ends the fenced turns, and the cloud continues
   * them at once. A restart (an update) leaves them paused for the next app.
   */
  async quit(reason: 'quit' | 'restart'): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.fencing()) {
      const dir = this.deps.dir();
      const claims = this.claims(this.deps.threads()) ?? []; // with what runs now, which the cloud continues
      const armed = this.armable(claims, readFence(dir));
      this.watchdog?.send({ t: 'sleep' });
      if (reason === 'quit') {
        for (const [key, w] of armed) {
          this.cutOff(w.path, quitWhy(this.rows.get(w.id)));
          this.watchdog?.send({ t: 'release', key });
        }
      }
      updateFence((file) => {
        for (const entry of Object.values(file.workspaces)) if (entry.state === 'armed') entry.state = 'unconfirmed';
      }, dir);
      // Nothing of a quit runs any more before the host hears it may continue.
      await this.watchdog?.bye();
      await this.tell(reason, claims, armed);
    }
    // What it paused for a restart stays paused, recorded for the next app to end.
    await this.watchdog?.bye();
  }

  /** A message typed here just now: with the cloud out of reach, that is keeping working here. */
  typed(path: string): void {
    const held = this.reach.outOfReach() ? leadHold(path, this.deps.dir()) : null;
    if (held === 'paused' || held === 'unconfirmed') this.keep(path);
  }

  /** The person's choice to go on here without the cloud's work (§25.3, "Continue without cloud work"). */
  keep(path: string): boolean {
    const key = fenceKey(path);
    const entry = readFence(this.deps.dir()).workspaces[key];
    // The cloud leads: only once a return has failed, so the checkout is never left with nobody on it.
    if (!entry || (entry.state === 'cloud' && !this.deps.handback?.stuck(path))) return false;
    updateFence((file) => void (file.workspaces[key] && (file.workspaces[key]!.state = 'kept')), this.deps.dir());
    this.watchdog?.send({ t: 'keep', key });
    this.deps.turns.adopt();
    this.deps.changed?.();
    return true;
  }

  /** What is not simply running here, for the chat's banner and Needs you. */
  stalled = () => this.deps.handback?.unfinished() ?? []; // failing cloud-made returns (mac-chat-cloud.ts)
  views(): LeadView[] {
    return leadViews(this.deps.dir(), this.times.takeoverAfterMs, this.notes, this.deps.handback, this.starting);
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.watchdog?.stop();
  }
}
