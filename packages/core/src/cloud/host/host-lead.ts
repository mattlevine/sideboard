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
 */

export type LeadRecord = {
  epoch: number;
  leader: Leader;
  /** The Mac fences it on `epoch`. */
  armed: boolean;
  /** Chats the Mac last said were running: what a takeover continues. */
  running: string[];
  since?: number;
  /** Led by the cloud: the chats that were running are going again there. */
  continued?: boolean;
  /** Why they are not yet, for the person. */
  problem?: string;
};

export type LeadFile = {
  v: 1;
  boot: string;
  seq: number;
  workspaces: Record<string, LeadRecord>;
  /** The number of a workspace that has since left the Mac's list, so it does not start over. */
  numbers?: Record<string, number>;
};

export type LeadTakeover = {
  /** Null when this host could continue the workspace now, with these chats running; else why not, for the person. */
  blocker(workspaceId: string, running: string[]): string | null;
  /** The cloud leads it now: continue the chats that were running. A rejection is tried again. */
  take(workspaceId: string, record: LeadRecord): Promise<void> | void;
};

export type HostLeadOptions = {
  load: () => LeadFile | null;
  save: (file: LeadFile) => void;
  /** Null until this host can continue a workspace: then nothing is armed. */
  takeover: LeadTakeover | null;
  times: LeadTimes;
  now: () => number;
  audit: (event: string, data: Record<string, string | number | boolean>) => void;
};

/** A takeover that failed is tried again after this long, this many times. */
const RETRY_AFTER_MS = 30_000;
const MAX_ATTEMPTS = 20;

export class HostLead {
  /** Takeovers in flight, and failed ones with how long until the next try. In memory: a restart tries again at once. */
  private readonly taking = new Set<string>();
  private readonly tries = new Map<string, { count: number; wait: number }>();
  private file: LeadFile;
  private silence = 0;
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

  private blocker(workspaceId: string, running: string[]): string | null {
    return this.opts.takeover ? this.opts.takeover.blocker(workspaceId, running) : 'your cloud host cannot continue a workspace yet';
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
      record.armed = claim.armed === record.epoch && this.blocker(claim.id, claim.running) === null;
      record.running = claim.running;
    }
    // An empty list says nothing about any one workspace: it disarms none.
    for (const [id, record] of claims.length ? Object.entries(this.file.workspaces) : []) {
      if (claimed.has(id) || record.leader !== 'mac') continue;
      if (record.epoch > 1) (this.file.numbers ??= {})[id] = record.epoch;
      delete this.file.workspaces[id];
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
      return [{ id, epoch: record.epoch, leader: record.leader, armable: record.leader === 'mac' && why === null, ...(why ? { why } : {}), ...(record.since ? { since: record.since } : {}) }];
    });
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
    // What the cloud already leads is tried again whether or not the Mac is back: it stays paused.
    this.retry(elapsed);
    this.silence += elapsed;
    if (this.silence < this.limit || !this.opts.takeover) return;
    for (const [id, record] of Object.entries(this.file.workspaces)) {
      // Nothing running: nothing to continue. It moves when something asks.
      if (record.leader !== 'mac' || !record.armed || record.running.length === 0) continue;
      if (this.blocker(id, record.running) !== null) continue;
      this.take(id, record);
    }
  }

  /** Cloud-led workspaces whose chats are not going yet: after a failure, or a restart of this host. */
  private retry(elapsed: number): void {
    for (const [id, record] of Object.entries(this.file.workspaces)) {
      if (record.leader !== 'cloud' || record.continued !== false || this.taking.has(id)) continue;
      const tried = this.tries.get(id);
      if (tried) {
        tried.wait -= elapsed;
        if (tried.wait > 0 || tried.count >= MAX_ATTEMPTS) continue;
      }
      this.continueChats(id, record);
    }
  }

  private take(id: string, record: LeadRecord): void {
    record.epoch += 1;
    record.leader = 'cloud';
    record.armed = false;
    record.since = this.opts.now();
    record.continued = false;
    // The new number is on disk before anything runs on it: a Mac that returns never shares it.
    this.opts.save(this.file);
    this.opts.audit('lead-taken', { chats: record.running.length });
    this.continueChats(id, record);
  }

  private continueChats(id: string, record: LeadRecord): void {
    if (!this.opts.takeover) return;
    this.taking.add(id);
    const epoch = record.epoch;
    const settle = (problem: string | null) => {
      this.taking.delete(id);
      const now = this.file.workspaces[id];
      if (!now || now.leader !== 'cloud' || now.epoch !== epoch) return;
      if (problem === null) {
        this.tries.delete(id);
        now.continued = true;
        delete now.problem;
      } else {
        this.tries.set(id, { count: (this.tries.get(id)?.count ?? 0) + 1, wait: RETRY_AFTER_MS });
        now.problem = problem.slice(0, 300);
        this.opts.audit('lead-continue-failed', { chats: now.running.length });
      }
      this.opts.save(this.file);
    };
    const failed = (err: unknown) => settle(err instanceof Error ? err.message : String(err));
    try {
      void Promise.resolve(this.opts.takeover.take(id, structuredClone(record))).then(() => settle(null), failed);
    } catch (err) {
      failed(err);
    }
  }
}
