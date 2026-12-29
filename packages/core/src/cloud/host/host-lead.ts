import type { LeadCommand, LeadRow, LeadTimes, Leader } from '../lead/wire.js';
import { parseLeadClaims } from '../lead/wire.js';

/**
 * Who leads each workspace, kept on the cloud host (docs/system/self-hosted-cloud.md
 * §25.3, F11): the owner Mac or the cloud, with a number that rises at each
 * handover.
 *
 * The host takes a workspace only from a Mac that said it fences it on the
 * current number, and only after that Mac has been silent longer than the
 * Mac's own deadline to pause. Silence is counted only while the host itself
 * is connected, and starts again when it was not: a host that was cut off
 * takes nothing over.
 *
 * One the pool has no room for, or may not create a machine for yet (the hourly
 * limit), is armed all the same and waits in line, first come first served:
 * nothing else about it may be in the way, and nothing here starts or creates a
 * machine the pool would refuse.
 *
 * An idle workspace is taken the same way, and only when the person left a
 * message for one of its chats and the Mac had said the host's copy of it was
 * up to date (host-asked.ts).
 */

export type LeadRecord = {
  epoch: number;
  leader: Leader;
  /** The Mac fences it on `epoch`. */
  armed: boolean;
  /** Chats the Mac last said were running: what a takeover continues. */
  running: string[];
  /** Its place in line for the pool's room, lowest first. Given when a turn is first heard of, kept until it ends. */
  place?: number;
  /** Idle, and the Mac said the host's copy of it is current: a message may start it here. */
  ready?: boolean;
  /** Idle, and the person has not let the Mac copy an idle workspace's files. */
  noIdle?: boolean;
  /** An idle one being taken: the chats with a message for them. */
  asked?: string[];
  since?: number;
  /** Led by the cloud: the chats that were running are going again there. */
  continued?: boolean;
  /** Why they are not yet, for the person. */
  problem?: string;
  /** The cloud workspace that continues it, once made. */
  target?: string;
  /** Something may have been told to run there: it is never handed back on the host's own word. */
  sent?: boolean;
  /** The number the Mac's paused turns are fenced on, while nothing has run here since: they may go on. */
  resume?: number;
  /** A takeover that was given back, until the Mac has the new number. */
  failed?: { why: string; chats: string[] };
};

export type LeadFile = {
  v: 1;
  boot: string;
  seq: number;
  workspaces: Record<string, LeadRecord>;
  /** The last place in line given out. */
  line?: number;
  /** The number of a workspace that has since left the Mac's list, so it does not start over. */
  numbers?: Record<string, number>;
};

/** Of those ahead in line: how many need a new cloud workspace, and how many add a machine to those counted now. */
export type Adds = { creates: number; machines: number };

export type LeadTakeover = {
  /**
   * Null when this host could continue the workspace now, with these chats
   * running; else why not, for the person. `ahead`: other workspaces that will
   * want the pool's room first; `adds`: what they add besides.
   */
  blocker(workspaceId: string, running: string[], ahead: number, adds?: Adds): string | null;
  /**
   * The blocker passes by itself, and nothing else is in the way: it can wait its turn. The pool is running all it may
   * (`max_running`), or with `'hourly'` it has created all it may this hour (`max_creates_per_hour`).
   */
  onlyRoom?(workspaceId: string, running: string[], ahead: number, adds?: Adds): boolean | 'hourly';
  /** Whether taking it creates a cloud workspace, and adds a machine to those counted. Without this, both. */
  needs?(workspaceId: string, chats: string[]): { create: boolean; machine: boolean };
  /** The cloud leads it now: continue the chats that were running. A rejection is tried again. */
  take(workspaceId: string, record: LeadRecord, progress: TakeoverProgress): Promise<void> | void;
  /** Given back to the Mac: the cloud workspace made for it takes nothing until another takeover. */
  release?(target: string): void;
  /** The person's messages waiting for chats here (host-asked.ts). */
  asks?: {
    /** Chats with one the cloud may run now. */
    chats(workspaceId: string): string[];
    /** A takeover is starting for them: the Mac is not given them. */
    claim(workspaceId: string, chatIds: string[]): void;
    /** The Mac leads again: what did not run is its own. */
    release(workspaceId: string): void;
    /** The workspaces whose messages are still kept from the Mac. */
    claimed(): string[];
    /** Send the cloud workspace what waits. False: not all of it could go yet. */
    deliver(workspaceId: string, target: string, current: () => boolean): Promise<boolean>;
  };
};

export type TakeoverProgress = {
  /** The cloud workspace that continues it. */
  made(target: string): void;
  /** A message to go on is about to be sent; `false`: it was turned away, and nothing was told. */
  sent(may: boolean): void;
};

/** A takeover this host cannot finish: waiting and trying again would end the same way. */
export class TakeoverRefused extends Error {}

export type HostLeadOptions = {
  load: () => LeadFile | null;
  save: (file: LeadFile) => void;
  /** Null until this host can continue a workspace: then nothing is armed. */
  takeover: LeadTakeover | null;
  times: LeadTimes;
  now: () => number;
  audit: (event: string, data: Record<string, string | number | boolean>) => void;
};

/**
 * A takeover that failed is tried again after this long, a little longer each
 * time. After this many tries with nothing told to run, the Mac gets it back.
 */
const RETRY_AFTER_MS = 30_000;
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const MAX_ATTEMPTS = 5;
/** A handback holds a failed takeover's next try off this long: it must not start work that is being taken away. */
const HANDBACK_HOLD_MS = 10 * 60_000;

export class HostLead {
  /** Takeovers in flight, and failed ones with how long until the next try. In memory: a restart tries again at once. */
  private readonly taking = new Set<string>();
  private readonly tries = new Map<string, { count: number; wait: number }>();
  /** Messages on their way to a cloud workspace, and how long until one that could not go is tried again. */
  private readonly delivering = new Set<string>();
  private readonly undelivered = new Map<string, number>();
  private file: LeadFile;
  private silence = 0;
  /** The queue has been put right with the leads once, since this host started. */
  private reconciled = false;
  /** Shorter after the Mac said it stopped, until it is heard again. */
  private limit: number;

  constructor(private readonly opts: HostLeadOptions) {
    this.file = opts.load() ?? { v: 1, boot: '', seq: 0, workspaces: {} };
    this.limit = opts.times.takeoverAfterMs;
  }

  leaderOf(workspaceId: string): Leader {
    return this.file.workspaces[workspaceId]?.leader ?? 'mac';
  }

  record(workspaceId: string): LeadRecord | undefined {
    return this.file.workspaces[workspaceId];
  }

  /** A takeover is under way: nothing comes back until it has ended. */
  busy(workspaceId: string): boolean {
    return this.taking.has(workspaceId) || this.delivering.has(workspaceId);
  }

  /** What a message left now would meet: the cloud leads, may start it, will if the Mac stays away, or may not. Null: the Mac never spoke of it. */
  cloudRuns(workspaceId: string): 'leads' | 'now' | 'soon' | 'unready' | 'off' | null {
    const record = this.file.workspaces[workspaceId];
    if (!record) return null;
    if (record.leader === 'cloud') return 'leads';
    if (record.noIdle && record.running.length === 0) return 'off';
    if (!record.armed || (!record.ready && record.running.length === 0)) return 'unready';
    return this.silence >= this.limit ? 'now' : 'soon';
  }

  /** Why the cloud could not run these chats, or null. A takeover that was given back says why it was. */
  blockerFor(workspaceId: string, chats: string[]): string | null {
    return this.file.workspaces[workspaceId]?.failed?.why ?? this.blocker(workspaceId, chats, false);
  }

  defer(workspaceId: string): void {
    this.tries.set(workspaceId, { count: this.tries.get(workspaceId)?.count ?? 0, wait: HANDBACK_HOLD_MS });
  }

  /**
   * The Mac has the cloud's files and sessions: it leads again, on a new
   * number. False when the cloud no longer leads it under `epoch`.
   */
  handBack(workspaceId: string, epoch: number): boolean {
    const record = this.file.workspaces[workspaceId];
    if (!record || record.leader !== 'cloud' || record.epoch !== epoch) return false;
    this.file.workspaces[workspaceId] = { epoch: epoch + 1, leader: 'mac', armed: false, running: [] };
    this.tries.delete(workspaceId);
    this.undelivered.delete(workspaceId);
    // On disk before the Mac hears it: what the cloud still held on the old number is over.
    this.opts.save(this.file);
    this.opts.takeover?.asks?.release(workspaceId);
    this.opts.audit('lead-returned', {});
    return true;
  }

  /**
   * Who wants the pool's room first, and what they add. `armedToo`: count those
   * the Mac fences now that are in line before this one, not only those the
   * cloud is already starting.
   */
  private ahead(workspaceId: string, armedToo: boolean): [starts: number, adds: Adds] {
    const mine = this.file.workspaces[workspaceId]?.place ?? Infinity;
    let starts = 0;
    const adds = { creates: 0, machines: 0 };
    // One already given a cloud workspace is not counted: its slot and machine are the pool's by then.
    for (const [id, r] of Object.entries(this.file.workspaces)) {
      const chats = r.running.length ? r.running : (r.asked ?? []);
      const first = r.leader === 'cloud' ? r.continued === false && !r.target : armedToo && r.armed && r.running.length > 0 && (r.place ?? 0) < mine;
      if (id === workspaceId || !first || chats.length === 0) continue;
      starts += 1;
      const needs = this.opts.takeover?.needs?.(id, chats);
      adds.creates += needs?.create === false ? 0 : 1;
      adds.machines += needs?.machine === false ? 0 : 1;
    }
    return [starts, adds];
  }

  private blocker(workspaceId: string, running: string[], armedToo = true): string | null {
    if (!this.opts.takeover) return 'your cloud host cannot continue a workspace yet';
    return this.opts.takeover.blocker(workspaceId, running, ...this.ahead(workspaceId, armedToo));
  }

  /** Whether only the pool's room is in the way of these running chats, and which: `'hourly'`, the create limit. */
  private waitsForRoom(workspaceId: string, running: string[]): boolean | 'hourly' {
    if (running.length === 0) return false;
    return this.opts.takeover?.onlyRoom?.(workspaceId, running, ...this.ahead(workspaceId, true)) ?? false;
  }

  private nextPlace(): number {
    return (this.file.line = (this.file.line ?? 0) + 1);
  }

  /** A turn the Mac fences that the cloud continues once there is room. */
  queued(workspaceId: string): boolean {
    const record = this.file.workspaces[workspaceId];
    return Boolean(record && record.leader === 'mac' && record.armed && !record.failed && this.waitsForRoom(workspaceId, record.running) !== false);
  }

  /** A beat, or the word that the Mac stopped. Null: not a message this host reads. */
  hear(command: LeadCommand): LeadRow[] | null {
    const claims = parseLeadClaims(command.workspaces);
    if (!claims || typeof command.boot !== 'string' || command.boot.length > 64 || !Number.isSafeInteger(command.seq)) return null;
    // One that was overtaken on the way says nothing about now.
    if (command.boot === this.file.boot && command.seq <= this.file.seq) return this.rows(claims.map((c) => c.id));
    this.file.boot = command.boot;
    this.file.seq = command.seq;
    this.silence = 0;
    this.limit =
      command.type !== 'lead-stopped' ? this.opts.times.takeoverAfterMs
      : command.reason === 'quit' ? 0
      : this.opts.times.stoppedTakeoverMs;
    const claimed = new Set<string>();
    for (const claim of claims) {
      claimed.add(claim.id);
      const record = (this.file.workspaces[claim.id] ??= { epoch: this.file.numbers?.[claim.id] ?? 1, leader: 'mac', armed: false, running: [] });
      if (record.leader === 'cloud') continue;
      // It fences on the new number, so it has heard what came of the takeover.
      if (claim.armed === record.epoch) {
        delete record.resume;
        delete record.failed;
      }
      record.running = claim.running;
      if (claim.running.length) record.place ??= this.nextPlace();
      else delete record.place;
    }
    // An empty list says nothing about any one workspace: it disarms none.
    for (const [id, record] of claims.length ? Object.entries(this.file.workspaces) : []) {
      if (claimed.has(id) || record.leader !== 'mac') continue;
      if (record.epoch > 1) (this.file.numbers ??= {})[id] = record.epoch;
      delete this.file.workspaces[id];
    }
    // Only now, with every claim in, and in line order: what is ahead of one is settled before it is asked about.
    const place = (id: string) => this.file.workspaces[id]!.place ?? Number.MAX_SAFE_INTEGER;
    for (const claim of [...claims].sort((a, b) => place(a.id) - place(b.id))) {
      const record = this.file.workspaces[claim.id]!;
      if (record.leader === 'cloud') continue;
      record.armed = claim.armed === record.epoch && (this.blocker(claim.id, claim.running) === null || this.waitsForRoom(claim.id, claim.running) !== false);
      if (record.armed && claim.ready && claim.running.length === 0) record.ready = true;
      else delete record.ready;
      if (claim.noIdle && claim.running.length === 0) record.noIdle = true;
      else delete record.noIdle;
    }
    this.opts.save(this.file);
    return this.rows(claims.map((c) => c.id));
  }

  /** What the Mac is told: what it named, and everything the cloud leads. */
  private rows(named: string[]): LeadRow[] {
    const ids = new Set([...named, ...Object.entries(this.file.workspaces).flatMap(([id, r]) => (r.leader === 'cloud' ? [id] : []))]);
    return [...ids].flatMap((id): LeadRow[] => {
      const record = this.file.workspaces[id];
      if (!record) return [];
      const why = record.leader === 'mac' ? this.blocker(id, record.running) : (record.problem ?? null);
      const row: LeadRow = { id, epoch: record.epoch, leader: record.leader, armable: record.leader === 'mac' && why === null };
      const waits = record.leader === 'mac' && why !== null && this.waitsForRoom(id, record.running);
      if (waits) row.queued = true;
      if (waits === 'hourly') row.hourly = true;
      return [{ ...row, ...(why ? { why } : {}), ...(record.since ? { since: record.since } : {}), ...(record.leader === 'mac' && record.resume ? { resume: record.resume } : {}), ...(record.failed ? { failed: record.failed } : {}), ...(record.leader === 'cloud' && (record.continued !== false || record.sent) ? { started: true } : {}) }];
    });
  }

  /** Why the cloud is not continuing a workspace with a turn going, for whoever reads the list. */
  whyOf(workspaceId: string): string | null {
    const record = this.file.workspaces[workspaceId];
    if (!record) return null;
    if (record.leader === 'cloud') return record.problem ?? null;
    return record.failed?.why ?? (record.running.length ? this.blocker(workspaceId, record.running) : null);
  }

  /**
   * `elapsed` since the last tick. `live`: this host is serving and the relay
   * has answered it lately.
   */
  tick(elapsed: number, live: boolean): void {
    if (!live) {
      this.silence = 0;
      return;
    }
    this.reconcile();
    // What the cloud already leads is tried again whether or not the Mac is back: it stays paused.
    this.retry(elapsed);
    this.silence += elapsed;
    this.deliver(elapsed);
    if (this.silence < this.limit || !this.opts.takeover) return;
    for (const { id, record, chats } of this.line()) {
      // No room, the hour's creates spent, or no sign-in: it waits in line, fenced, until there is. Asking makes nothing.
      if (this.blocker(id, chats, false) !== null) continue;
      if (record.running.length === 0) {
        record.asked = chats;
        this.opts.takeover.asks!.claim(id, chats);
      } else delete record.asked;
      this.take(id, record);
    }
  }

  /**
   * What this host may take from a silent Mac, in the order it takes it: turns
   * that were cut off, first come first served, then messages to idle chats.
   */
  private line(): { id: string; record: LeadRecord; chats: string[] }[] {
    let placed = false;
    const line = Object.entries(this.file.workspaces).flatMap(([id, record]) => {
      if (record.leader !== 'mac' || !record.armed) return [];
      // Nothing running: nothing to continue. It moves when the person asks something of it.
      const idle = record.running.length === 0;
      const chats = !idle ? record.running : record.ready ? (this.opts.takeover!.asks?.chats(id) ?? []) : [];
      if (chats.length === 0) return [];
      if (idle && record.place === undefined) {
        record.place = this.nextPlace();
        placed = true;
      }
      return [{ id, record, chats }];
    });
    if (placed) this.opts.save(this.file);
    return line.sort((a, b) => (a.record.place ?? 0) - (b.record.place ?? 0));
  }

  /**
   * A claim on the queue and the lead are written one after the other, so a
   * restart between them can leave messages kept from a Mac that leads: they
   * are its own again. Only the lead file says who leads.
   */
  private reconcile(): void {
    const asks = this.opts.takeover?.asks;
    if (this.reconciled || !asks) return;
    for (const id of asks.claimed()) if (this.leaderOf(id) !== 'cloud') asks.release(id);
    this.reconciled = true;
  }

  /** What waits for chats the cloud leads goes to their workspace, once each. */
  private deliver(elapsed: number): void {
    const asks = this.opts.takeover?.asks;
    if (!asks) return;
    for (const [id, record] of Object.entries(this.file.workspaces)) {
      const { target, epoch } = record;
      if (record.leader !== 'cloud' || record.continued === false || !target || this.delivering.has(id)) continue;
      // A return under way (`defer`) takes nothing new, unless the Mac went quiet in the middle of it.
      if (this.tries.has(id) && this.silence < this.limit) continue;
      const wait = (this.undelivered.get(id) ?? 0) - elapsed;
      if (wait > 0) {
        this.undelivered.set(id, wait);
        continue;
      }
      this.undelivered.delete(id);
      this.delivering.add(id);
      const current = () => this.file.workspaces[id]?.leader === 'cloud' && this.file.workspaces[id]?.epoch === epoch;
      void asks
        .deliver(id, target, current)
        .catch(() => false)
        .then((all) => {
          this.delivering.delete(id);
          if (!all) this.undelivered.set(id, RETRY_AFTER_MS);
        });
    }
  }

  /** Cloud-led workspaces whose chats are not going yet: after a failure, or a restart of this host. */
  private retry(elapsed: number): void {
    for (const [id, record] of Object.entries(this.file.workspaces)) {
      if (record.leader !== 'cloud' || record.continued !== false || this.taking.has(id)) continue;
      const tried = this.tries.get(id);
      if (tried) {
        tried.wait -= elapsed;
        if (tried.wait > 0) continue;
      }
      this.continueChats(id, record);
    }
  }

  private take(id: string, record: LeadRecord): void {
    record.resume ??= record.epoch;
    delete record.failed;
    delete record.problem;
    delete record.target;
    delete record.sent;
    delete record.ready;
    record.epoch += 1;
    record.leader = 'cloud';
    record.armed = false;
    record.since = this.opts.now();
    record.continued = false;
    // The new number is on disk before anything runs on it: a Mac that returns never shares it.
    this.opts.save(this.file);
    this.opts.audit('lead-taken', { chats: record.running.length, asked: record.asked?.length ?? 0 });
    this.continueChats(id, record);
  }

  private continueChats(id: string, record: LeadRecord): void {
    if (!this.opts.takeover) return;
    this.taking.add(id);
    const epoch = record.epoch;
    const current = () => {
      const now = this.file.workspaces[id];
      return now?.leader === 'cloud' && now.epoch === epoch ? now : null;
    };
    const settle = (problem: string | null, refused = false) => {
      this.taking.delete(id);
      const now = current();
      if (!now) return;
      if (problem === null) {
        this.tries.delete(id);
        now.continued = true;
        delete now.problem;
        delete now.resume;
      } else {
        const count = (this.tries.get(id)?.count ?? 0) + 1;
        // With why: the Mac hears it once, and the person asking later has only this log.
        this.opts.audit('lead-continue-failed', { chats: now.running.length, why: problem.slice(0, 300) });
        // With nothing told to run there, the Mac has it back rather than a takeover that runs nowhere.
        if (!now.sent && (refused || count >= MAX_ATTEMPTS)) return this.giveBack(id, now, problem.slice(0, 300));
        this.tries.set(id, { count, wait: Math.min(RETRY_AFTER_MS * count, MAX_RETRY_AFTER_MS) });
        now.problem = problem.slice(0, 300);
      }
      this.opts.save(this.file);
    };
    const failed = (err: unknown) => settle(err instanceof Error ? err.message : String(err), err instanceof TakeoverRefused);
    const progress: TakeoverProgress = {
      made: (target) => {
        const now = current();
        if (!now) return;
        now.target = target;
        this.opts.save(this.file);
      },
      sent: (may) => {
        const now = current();
        if (!now) return;
        // On disk before the message goes: after a restart it is not taken back on a guess.
        if (may) now.sent = true;
        else delete now.sent;
        this.opts.save(this.file);
      },
    };
    try {
      void Promise.resolve(this.opts.takeover.take(id, structuredClone(record), progress)).then(() => settle(null), failed);
    } catch (err) {
      failed(err);
    }
  }

  /** The Mac leads again, on a new number. */
  private giveBack(id: string, record: LeadRecord, why: string): void {
    const { epoch, running, target, resume, asked } = record;
    const chats = running.length ? running : (asked ?? []);
    const next: LeadRecord = { epoch: epoch + 1, leader: 'mac', armed: false, running, failed: { why, chats }, ...(resume ? { resume } : {}), ...(record.place ? { place: record.place } : {}) };
    this.file.workspaces[id] = next;
    this.tries.delete(id);
    // Something the host can see is in the way: it stays in line, and goes when that clears. Else it is not tried again unasked.
    next.armed = this.blocker(id, chats, false) !== null;
    if (next.armed && running.length === 0) next.ready = true;
    this.opts.save(this.file);
    this.opts.takeover?.asks?.release(id);
    this.opts.audit('lead-given-back', { chats: running.length, why });
    if (target) this.opts.takeover?.release?.(target);
  }
}
