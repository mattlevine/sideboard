/**
 * Who fires each occurrence of a cloud automation, kept on the cloud host
 * (docs/system/cloud-automations-claims.md): the owner Mac or the cloud.
 *
 * The host is the only source of due times. The Mac has first claim while it is
 * heard; once it is silent the host claims each occurrence as it falls due, and
 * goes on doing so, relay or no relay, until the Mac is heard again. A claim is
 * on disk before anything starts, with the time it ends.
 */
import { randomBytes } from 'node:crypto';
import { hasZone } from '../automation/schedule-zone.js';
import type { AutomationOccurrence, AutomationRunResult, ClaimedAutomation } from '../automation/types.js';
import {
  AUTOMATION_TIMES,
  parseAutomationBeat,
  parseAutomationClaim,
  type AutomationReply,
  type AutomationRunEnd,
  type AutomationRunReport,
  type AutomationRunState,
  type AutomationTimes,
} from '../automation/wire.js';
import { advance, firstDue, slack } from './host-automation-due.js';

type Claim = {
  run: string;
  by: 'mac' | 'cloud';
  /** The occurrence it took; null for a run that took none (Run now). */
  due: number | null;
  at: number;
  until: number;
  /** Mac: the app run that holds it, the message that took it, and whether a beat has listed the run. */
  boot?: string;
  seq?: number;
  listed?: boolean;
  /** Mac: when it last asked for this claim, where that was after it was granted. */
  askedAt?: number;
  /** The Mac was heard and did not claim it. */
  missed?: true;
};

type Tracked = {
  /** The schedule `due` was worked out from. */
  when: string;
  /** The next occurrence; null when there is none (a one-time job that has fired). */
  due: number | null;
  claim?: Claim;
  /** An occurrence the Mac was granted and never started: the host fires it now. */
  owed?: number;
  /** When the last claim ended. */
  freed?: number;
  /** An occurrence that fell due while the host was out of touch: the Mac may have run it, so the host does not. */
  unsure?: number;
};

export type AutomationClaimsFile = {
  v: 1;
  boot: string;
  seq: number;
  automations: Record<string, Tracked>;
  /** Runs whose end is known, so hearing of one again changes nothing. */
  ended: string[];
  /** When the host was last on the relay (kept to about half a minute), and whether it was firing then. */
  live?: { at: number; leading: boolean };
  /** Whether the last word from the Mac said it claims prompt automations. */
  prompts?: boolean;
};

export type AutomationOutcome = {
  id: string;
  run: string;
  due: number | null;
  by: 'mac' | 'cloud';
  outcome: AutomationRunEnd;
  /** Nobody can say it ran, and it is not safe to run again: the person is told. */
  alert: boolean;
  missedByMac: boolean;
  /** A cloud run that returned one. */
  result?: AutomationRunResult;
  /** Why there is none, where the host knows. */
  reason?: string;
};

export type HostAutomationOptions = {
  /** The automations that are ready to run here, and only those (not paused ones). */
  grants: () => ClaimedAutomation[];
  load: () => AutomationClaimsFile | null;
  save: (file: AutomationClaimsFile) => void;
  /** One cloud firing. `run` is the claim's run id. */
  run: (occurrence: AutomationOccurrence, run: string) => Promise<AutomationRunResult>;
  /**
   * A cloud claim with no run going in this process: the host restarted. The
   * promise follows a run that outlives the host. Null: it ended with the
   * process. Throws: cannot say now, so the claim stays and it is asked again.
   */
  resume?: (occurrence: AutomationOccurrence, run: string) => Promise<AutomationRunResult> | null;
  /** A cloud run over with no run going here: settles as `run` does, however late. Throws: cannot say yet. */
  finished?: (occurrence: AutomationOccurrence, run: string) => Promise<AutomationRunResult> | null;
  /** True after `grants` left out ones it could not read: nothing is forgotten meanwhile. */
  partial?: () => boolean;
  /** An owner Mac is connected and has not said it claims prompt automations. */
  unprovenMac?: () => boolean;
  ended?: (outcome: AutomationOutcome) => void;
  now: () => number;
  times?: Partial<AutomationTimes>;
  audit: (event: string, data: Record<string, string | number | boolean>) => void;
};

const ENDED_KEPT = 500;
/** How often the time of being in touch is written down: a restart is counted from it. */
const LIVE_KEPT_MS = 30_000;
const UNSURE = 'it fell due while your cloud was out of touch, and may have run on your Mac';

export class HostAutomationLead {
  private readonly times: AutomationTimes;
  private file: AutomationClaimsFile;
  private unreadable = false;
  /** Automations already audited for a clock schedule with no time zone. */
  private readonly noZone = new Set<string>();
  /** Cloud runs going in this process: a claim on disk with none was lost to a restart. */
  private readonly running = new Set<string>();
  /** Runs already audited as not yet resumable: they are asked about every tick. */
  private readonly deferred = new Set<string>();
  private silence = 0;
  private connected = 0;
  /** How long an owner Mac has been connected without saying it claims prompt automations. */
  private unprovenFor = 0;
  private unproven = false;
  /** Shorter after the Mac said it stopped, until it is heard again. */
  private limit: number;
  /** The Mac fell silent: the cloud fires until it is heard again, whether or not the relay is there. */
  private leading = false;
  /** Off the relay since `file.live.at`: a new process starts that way. In hold but on the relay is not off it. */
  private out = true;

  constructor(private readonly opts: HostAutomationOptions) {
    this.times = { ...AUTOMATION_TIMES, ...opts.times };
    this.file = opts.load() ?? { v: 1, boot: '', seq: 0, automations: {}, ended: [] };
    this.limit = this.times.silentMs;
  }

  /** Before the Mac fires. Null: not a message this host reads. */
  claim(message: unknown): AutomationReply | null {
    const command = parseAutomationClaim(message);
    if (!command) return null;
    this.heard(command, this.times.silentMs);
    const grants = this.sync();
    const answer = (granted: boolean, why?: 'taken' | 'running'): AutomationReply => {
      this.opts.save(this.file);
      return { ...this.view(grants, []), claim: { granted, ...(why ? { why } : {}) } };
    };
    // It cannot say: the Mac decides as it does with no answer.
    if (this.unreadable || this.cannotSee(command.id, grants)) return { automations: [], runs: [] };
    const tracked = this.file.automations[command.id];
    // Not one this host would fire: nothing to take, and nothing to hold the Mac back for.
    if (!tracked) return answer(true);
    this.expire(command.id, tracked, grants);
    const held = tracked.claim;
    const now = this.opts.now();
    // Asked for again by the app run that has not started it: the answer was lost.
    const again = held?.by === 'mac' && !held.listed && held.boot === command.boot && (held.run === command.run || (command.due !== null && held.due === command.due));
    if (held && again) {
      // A Mac that asks and never starts has no longer than one that never asks.
      if (held.due !== null && now - held.at >= this.times.missedAfterMs) {
        delete tracked.claim;
        tracked.owed = held.due;
        return answer(false, 'taken');
      }
      Object.assign(held, { run: command.run, seq: command.seq, askedAt: now, until: now + this.runLimit(grants.get(command.id)) });
      return answer(true);
    }
    if (held?.run === command.run) return answer(true);
    if (held) return answer(false, 'running');
    const grant = grants.get(command.id);
    // Removed since: this host will not fire it.
    if (!grant) return answer(true);
    if (command.due !== null && (tracked.due === null || command.due < tracked.due)) return answer(false, 'taken');
    tracked.claim = { run: command.run, by: 'mac', due: command.due, at: now, until: now + this.runLimit(grant), boot: command.boot, seq: command.seq, listed: false };
    // A newer occurrence covers one still owed: what was missed fires once.
    if (command.due !== null) delete tracked.owed;
    advance(this.times, tracked, grant.when, command.due, now);
    return answer(true);
  }

  /** A beat, or the word that the Mac stopped. Null: not a message this host reads. */
  hear(message: unknown): AutomationReply | null {
    const command = parseAutomationBeat(message);
    if (!command) return null;
    const grants = this.sync();
    // One that was overtaken on the way says nothing about now.
    if (command.boot === this.file.boot && command.seq <= this.file.seq) return this.view(grants, command.runs);
    const limit = command.type !== 'automation-stopped' ? this.times.silentMs : command.reason === 'quit' ? 0 : this.times.sleptSilentMs;
    this.heard(command, limit);
    // Oldest first: each takes the occurrence before the next one's.
    for (const report of [...command.runs].sort((a, b) => b.ago - a.ago)) this.report(command.boot, command.seq, report, grants);
    // It has now said what it ran, so nothing is in doubt.
    for (const tracked of Object.values(this.file.automations)) delete tracked.unsure;
    const now = this.opts.now();
    for (const [id, tracked] of Object.entries(this.file.automations)) {
      const claim = tracked.claim;
      if (claim?.by !== 'mac') continue;
      // The app restarted and did not name it: whether it ran is not known.
      if (claim.boot !== command.boot) this.end(id, tracked, 'unknown', grants);
      else if (!claim.listed && command.seq > claim.seq! && now - (claim.askedAt ?? claim.at) >= this.times.notTakenMs) {
        delete tracked.claim;
        if (claim.due !== null) tracked.owed = claim.due;
      }
    }
    this.opts.save(this.file);
    return this.view(grants, command.runs);
  }

  /**
   * `elapsed` since the last tick. `serving`: past hold and not stopping.
   * `live`: the relay has answered it lately.
   */
  tick(elapsed: number, serving: boolean, live: boolean): void {
    if (!serving) {
      this.silence = this.connected = this.unprovenFor = 0;
      this.leading = false;
      if (!live) this.out = true;
      else if (this.inTouch(this.file.live?.leading ?? false)) this.opts.save(this.file);
      return;
    }
    this.silence = live ? this.silence + elapsed : 0;
    this.connected = live ? this.connected + elapsed : 0;
    this.unproven = this.opts.unprovenMac?.() === true;
    this.unprovenFor = this.unproven ? this.unprovenFor + elapsed : 0;
    const silent = live && this.silence >= this.limit;
    if (silent) this.leading = true;
    const before = JSON.stringify(this.file);
    if (live) this.inTouch(this.leading);
    else this.out = true;
    const grants = this.sync();
    const fire: Array<[string, number, boolean, boolean]> = [];
    for (const [id, tracked] of Object.entries(this.file.automations)) {
      this.expire(id, tracked, grants);
      const claim = tracked.claim;
      if (claim?.by === 'mac' && silent) this.end(id, tracked, 'unknown', grants);
      if (claim?.by === 'cloud' && !this.running.has(claim.run)) this.pickUp(id, tracked, claim, grants);
      const grant = grants.get(id);
      if (tracked.claim || !grant) continue;
      const now = this.opts.now();
      if (grant.needsMacClaim && (this.file.prompts !== true || this.unproven)) {
        this.leaveToMac(id, tracked, grant, now);
      } else if (tracked.owed !== undefined) {
        if (live || this.leading) fire.push([id, tracked.owed, false, true]);
      } else if (tracked.due !== null && now >= tracked.due) {
        if (this.leading && tracked.unsure === tracked.due) this.skip(id, tracked, grants);
        else if (this.leading) fire.push([id, tracked.due, false, false]);
        // Counted while connected: after an outage the Mac has this long to say what it ran.
        // From the due time, or from when an earlier run let go of it if that was later.
        else if (live && tracked.unsure !== tracked.due && this.connected >= this.times.missedAfterMs && now - Math.max(tracked.due, tracked.freed ?? 0) >= this.times.missedAfterMs) fire.push([id, tracked.due, true, false]);
      }
    }
    if (fire.length === 0) {
      if (JSON.stringify(this.file) !== before) this.opts.save(this.file);
      return;
    }
    const started = fire.map(([id, due, missed, owed]) => this.take(id, due, missed, owed, grants));
    // On disk before any of them starts.
    this.opts.save(this.file);
    for (const start of started) start();
  }

  /**
   * On the relay. Just back on it: what fell due meanwhile may have run on a
   * Mac that then went off, unless the cloud was already firing. One not safe to
   * run twice is then the Mac's to claim and nobody else's. True: to be saved.
   */
  private inTouch(leading: boolean): boolean {
    const now = this.opts.now();
    const last = this.file.live;
    let marked = false;
    if (this.out && last && !last.leading) {
      const grants = this.sync();
      for (const [id, tracked] of Object.entries(this.file.automations)) {
        if (grants.get(id)?.safeToRunTwice !== false || tracked.due === null || tracked.due <= last.at || tracked.due > now) continue;
        tracked.unsure = tracked.due;
        marked = true;
      }
    }
    this.out = false;
    if (!marked && last && now - last.at < LIVE_KEPT_MS && last.leading === leading) return false;
    this.file.live = { at: now, leading };
    return true;
  }

  /** The cloud's to fire, and it cannot know the Mac did not: recorded as never run, and the person told. */
  private skip(id: string, tracked: Tracked, grants: Map<string, ClaimedAutomation>): void {
    const due = tracked.due!;
    delete tracked.unsure;
    advance(this.times, tracked, grants.get(id)!.when, due, this.opts.now());
    this.opts.audit('automation-skipped-unsure', { automation: id });
    this.record({ id, run: `cloud-${randomBytes(12).toString('hex')}`, due, by: 'cloud', outcome: 'unknown', alert: true, missedByMac: false, reason: UNSURE });
  }

  private take(id: string, due: number, missed: boolean, owed: boolean, grants: Map<string, ClaimedAutomation>): () => void {
    const tracked = this.file.automations[id]!;
    const now = this.opts.now();
    const run = `cloud-${randomBytes(12).toString('hex')}`;
    tracked.claim = { run, by: 'cloud', due, at: now, until: now + this.runLimit(grants.get(id)), ...(missed ? { missed: true } : {}) };
    delete tracked.owed;
    // An owed one moved the schedule on when the Mac was granted it.
    if (!owed) advance(this.times, tracked, grants.get(id)!.when, due, now);
    if (missed) this.opts.audit('automation-missed-by-mac', { automation: id });
    return () => this.follow(id, run, () => this.opts.run({ id, due }, run));
  }

  /** A run going for a claim, to its end. */
  private follow(id: string, run: string, start: () => Promise<AutomationRunResult>): void {
    this.running.add(run);
    void Promise.resolve()
      .then(start)
      .then(
        (result) => this.settle(id, run, result.counted ? 'counted' : 'failed', result),
        (err: unknown) => this.settle(id, run, 'failed', undefined, err instanceof Error ? err.message : String(err)),
      );
  }

  /** A claim on disk with nothing going here: a restart. */
  private pickUp(id: string, tracked: Tracked, claim: Claim, grants: Map<string, ClaimedAutomation>): void {
    let going: Promise<AutomationRunResult> | null;
    try {
      going = this.opts.resume?.({ id, due: claim.due! }, claim.run) ?? null;
    } catch {
      if (!this.deferred.has(claim.run)) this.opts.audit('automation-resume-later', { automation: id });
      this.deferred.add(claim.run);
      return;
    }
    if (!going) return this.end(id, tracked, 'unknown', grants);
    this.follow(id, claim.run, () => going);
  }

  /**
   * A Mac that does not claim prompt automations runs them by itself, so the
   * cloud fires none. Once it is clear the Mac is such a one, its occurrences
   * are moved past, so an app that does claim them does not run them again.
   */
  private leaveToMac(id: string, tracked: Tracked, grant: ClaimedAutomation, now: number): void {
    // Not known yet (a Mac may only just have connected): what is owed stays owed.
    if (this.file.prompts !== false && this.unprovenFor < this.times.missedAfterMs) return;
    const owed = tracked.owed !== undefined;
    delete tracked.owed;
    const late = tracked.due !== null && tracked.unsure !== tracked.due && now - tracked.due >= this.times.missedAfterMs;
    if (late) advance(this.times, tracked, grant.when, tracked.due!, now);
    if (owed || late) this.opts.audit('automation-left-to-mac', { automation: id });
  }

  private settle(id: string, run: string, outcome: AutomationRunEnd, result?: AutomationRunResult, reason?: string): void {
    this.running.delete(run);
    const tracked = this.file.automations[id];
    // Its claim had ended: it is already recorded.
    if (tracked?.claim?.run !== run) return;
    this.end(id, tracked, outcome, this.sync(), result, reason);
    this.opts.save(this.file);
  }

  private heard({ boot, seq, prompts }: { boot: string; seq: number; prompts?: true }, limit: number): void {
    this.file.boot = boot;
    this.file.seq = seq;
    this.file.prompts = prompts === true;
    this.silence = 0;
    this.leading = false;
    this.limit = limit;
  }

  /** The run limit: recorded failed, and the next occurrence is free. */
  private expire(id: string, tracked: Tracked, grants: Map<string, ClaimedAutomation>): void {
    const claim = tracked.claim;
    // Before the limit: after a restart it may have ended long ago, and gets one of its own to be told in.
    if (claim?.by === 'cloud' && !this.running.has(claim.run)) {
      let going: Promise<AutomationRunResult> | null | undefined;
      try {
        going = this.opts.finished?.({ id, due: claim.due! }, claim.run);
      } catch {
        return;
      }
      if (going) {
        claim.until = this.opts.now() + this.runLimit(grants.get(id));
        return this.follow(id, claim.run, () => going);
      }
    }
    if (tracked.claim && this.opts.now() >= tracked.claim.until) {
      this.opts.audit('automation-run-limit', { automation: id });
      this.end(id, tracked, 'failed', grants, undefined, 'it was not done within its time limit');
    }
  }

  private end(id: string, tracked: Tracked, outcome: AutomationRunEnd, grants: Map<string, ClaimedAutomation>, result?: AutomationRunResult, reason?: string): void {
    const claim = tracked.claim!;
    delete tracked.claim;
    tracked.freed = this.opts.now();
    const grant = grants.get(id);
    const lost = outcome === 'unknown';
    const alert = lost && !grant?.safeToRunTwice;
    // Safe to run twice: a one-time job runs again. A repeating one is covered by its next occurrence.
    if (lost && !alert && grant?.when.kind === 'once' && claim.due !== null) tracked.due = claim.due;
    if (lost) this.opts.audit('automation-run-lost', { automation: id, by: claim.by });
    this.record({ id, run: claim.run, due: claim.due, by: claim.by, outcome: alert ? 'failed' : outcome, alert, missedByMac: claim.missed === true, ...(result ? { result } : {}), ...(reason ? { reason: reason.slice(0, 300) } : {}) });
  }

  private record(outcome: AutomationOutcome): void {
    this.file.ended = [...this.file.ended.filter((run) => run !== outcome.run), outcome.run].slice(-ENDED_KEPT);
    try {
      this.opts.ended?.(outcome);
    } catch {
      // Whoever listens failing changes no claim.
    }
  }

  /** A run the Mac lists: its claim, or one for it if the occurrence is still free. */
  private report(boot: string, seq: number, report: AutomationRunReport, grants: Map<string, ClaimedAutomation>): void {
    const tracked = this.file.automations[report.id];
    if (!tracked) return;
    const claim = tracked.claim;
    if (claim?.run === report.run) {
      claim.listed = true;
      if (report.end) this.end(report.id, tracked, report.end, grants);
      return;
    }
    if (this.file.ended.includes(report.run)) return;
    const grant = grants.get(report.id);
    if (!grant) return;
    const now = this.opts.now();
    const startedAt = now - report.ago;
    // A lost claim, or a run made while cut off: take the occurrence it was, so the host does not fire it.
    let took: number | null = null;
    if (!report.manual && tracked.due !== null && (report.due !== null ? report.due >= tracked.due : startedAt >= tracked.due - slack(this.times, grant.when))) {
      took = tracked.due;
      delete tracked.owed;
      advance(this.times, tracked, grant.when, took, startedAt);
    } else if (!report.manual && report.due !== null && tracked.owed === report.due) {
      took = tracked.owed;
      delete tracked.owed;
    }
    const until = startedAt + this.runLimit(grant);
    if (!claim && !report.end && until > now) {
      tracked.claim = { run: report.run, by: 'mac', due: took, at: startedAt, until, boot, seq, listed: true };
    } else if (report.end) {
      const alert = report.end === 'unknown' && !grant.safeToRunTwice;
      this.record({ id: report.id, run: report.run, due: took ?? report.due, by: 'mac', outcome: alert ? 'failed' : report.end, alert, missedByMac: false });
    }
  }

  /** A prompt's run has longer than a command's. */
  private runLimit(automation: ClaimedAutomation | undefined): number {
    return automation?.runLimitMs ?? this.times.runLimitMs;
  }

  /** The records matched to the grants as they are now. */
  private sync(): Map<string, ClaimedAutomation> {
    let list: ClaimedAutomation[];
    try {
      list = this.opts.grants();
      this.unreadable = false;
    } catch {
      this.unreadable = true;
      return new Map(); // unreadable: fire nothing, forget nothing
    }
    const grants = new Map(list.filter((g) => this.zoned(g)).map((g) => [g.id, g]));
    for (const [id, tracked] of Object.entries(this.file.automations)) if (!grants.has(id) && !tracked.claim && !this.opts.partial?.()) delete this.file.automations[id];
    for (const grant of grants.values()) {
      const when = JSON.stringify(grant.when);
      const tracked = this.file.automations[grant.id];
      if (!tracked) this.file.automations[grant.id] = { when, due: firstDue(this.times, grant.when, this.opts.now()) };
      else if (tracked.when !== when) {
        Object.assign(tracked, { when, due: firstDue(this.times, grant.when, this.opts.now()) });
        delete tracked.owed;
      }
    }
    return grants;
  }

  /** Tracked, and not listed only because its list could not be read. */
  private cannotSee(id: string, grants: Map<string, ClaimedAutomation>): boolean {
    return !grants.has(id) && (this.unreadable || (this.opts.partial?.() === true && id in this.file.automations));
  }

  /** A clock time means the Mac's zone: one that names none is never computed here. */
  private zoned(grant: ClaimedAutomation): boolean {
    if (hasZone(grant.when)) return true;
    if (!this.noZone.has(grant.id)) this.opts.audit('automation-no-time-zone', { automation: grant.id });
    this.noZone.add(grant.id);
    return false;
  }

  private view(grants: Map<string, ClaimedAutomation>, reports: readonly AutomationRunReport[]): AutomationReply {
    const now = this.opts.now();
    const automations = Object.entries(this.file.automations).flatMap(([id, t]) =>
      grants.has(id) || this.unreadable ? [{ id, due: t.due, in: t.due === null ? null : t.due - now, holder: t.claim?.by ?? null }] : [],
    );
    const runs = reports.map((r): AutomationRunState => {
      if (this.file.automations[r.id]?.claim?.run === r.run) return { run: r.run, state: 'held' };
      // With the list unreadable, an end may not have been taken in: the Mac says it again.
      return { run: r.run, state: r.end && !this.cannotSee(r.id, grants) ? 'done' : this.file.ended.includes(r.run) ? 'ended' : 'open' };
    });
    return { automations, runs };
  }
}
