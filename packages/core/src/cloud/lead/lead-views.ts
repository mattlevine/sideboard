import { fenceKey, maybePaused, pausedPath, readFence } from './fence-file.js';
import type { MacHandback } from './mac-handback.js';
import type { LeadView } from './mac-lead-types.js';
import { readPaused } from './watchdog.js';
import type { LeadRow } from './wire.js';

/** What is not simply running here, one line per checkout, for the chat's banner and Needs you. */

/** A reason has to stay this long before it is said: at a turn's start the copy is still on its way. */
export const UNCOVERED_AFTER_MS = 60_000;

type Reason = { path: string; why: string; since: number; queued?: boolean; hourly?: boolean };
/** What the host last said of one, for the person. */
type Word = { why: string; queued: boolean; hourly?: boolean };

/** Why the cloud did not, or would not, continue a checkout's turn. In memory: the host says it again. */
export class LeadNotes {
  /** A takeover that was given back, until a new turn starts there. */
  private readonly failed = new Map<string, Reason>();
  private readonly told = new Set<string>();
  /** A turn runs here that the cloud could not take. */
  private readonly uncovered = new Map<string, Reason>();
  /** The host's word on a checkout the cloud leads, or one that is paused. */
  private readonly said = new Map<string, Word & { id: string }>();

  constructor(private readonly now: () => number) {}

  /**
   * One answered beat. `waiting`: why the Mac itself has not armed it.
   * `armed`: the host has been told this Mac fences it, without which nothing
   * is queued there.
   */
  heard(claims: { id: string; path: string; running: unknown[] }[], rows: Map<string, LeadRow>, waiting: (id: string) => string | null, armed: (path: string) => boolean): void {
    this.forget(claims, rows);
    for (const claim of claims) {
      const key = fenceKey(claim.path);
      const row = rows.get(claim.id);
      const fenced = row?.queued === true && armed(claim.path);
      const hourly = fenced && row?.hourly === true;
      if (row?.why) this.said.set(key, { id: claim.id, why: row.why, queued: fenced, hourly });
      else this.said.delete(key);
      if (row?.failed && !this.told.has(`${claim.id}:${row.epoch}`)) {
        this.told.add(`${claim.id}:${row.epoch}`);
        this.failed.set(key, { path: claim.path, why: row.failed.why, since: this.now() });
      }
      const missing = row?.armable || row?.queued ? waiting(claim.id) : null;
      const why = row?.leader === 'mac' && claim.running.length ? (row.armable ? missing : (missing ?? row.why ?? null)) : null;
      const prior = this.uncovered.get(key);
      if (!why) this.uncovered.delete(key);
      else this.uncovered.set(key, { path: claim.path, why, since: prior?.why === why ? prior.since : this.now(), ...(fenced && !missing ? { queued: true, ...(hourly ? { hourly } : {}) } : {}) });
    }
  }

  /** What left the mirror list has no more to say: only what the cloud still leads does. */
  private forget(claims: { path: string }[], rows: Map<string, LeadRow>): void {
    const listed = new Set(claims.map((c) => fenceKey(c.path)));
    for (const notes of [this.failed, this.uncovered]) for (const key of notes.keys()) if (!listed.has(key)) notes.delete(key);
    for (const [key, said] of this.said) if (!listed.has(key) && rows.get(said.id)?.leader !== 'cloud') this.said.delete(key);
  }

  /** A new turn there: what became of the last takeover is history. */
  started(path: string): void {
    this.failed.delete(fenceKey(path));
  }

  clear(): void {
    this.failed.clear();
    this.uncovered.clear();
    this.said.clear();
  }

  word(key: string): Word | undefined {
    const said = this.said.get(key);
    return said && { why: said.why, queued: said.queued, ...(said.hourly ? { hourly: true } : {}) };
  }

  /** Checkouts that run here normally and still have something to say. */
  others(listed: ReadonlySet<string>): LeadView[] {
    const out: LeadView[] = [];
    for (const [key, r] of this.failed) if (!listed.has(key)) out.push({ path: r.path, state: 'uncovered', at: null, why: r.why, failed: true });
    for (const [key, r] of this.uncovered) {
      if (!listed.has(key) && !this.failed.has(key) && this.now() - r.since >= UNCOVERED_AFTER_MS) out.push({ path: r.path, state: 'uncovered', at: null, why: r.why, ...(r.queued ? { queued: true } : {}), ...(r.hourly ? { hourly: true } : {}) });
    }
    return out;
  }
}

export const stalledNote = (why: string) => `This was started in your cloud and has not come back to this Mac yet: ${why}`;

/** `starting`: paused checkouts the cloud leads and has not started yet. */
export function leadViews(dir: string, takeoverAfterMs: number, notes: LeadNotes, handback?: MacHandback, starting: ReadonlySet<string> = new Set()): LeadView[] {
  const file = readFence(dir);
  const paused = readPaused(pausedPath(dir));
  const cards = handback?.cards() ?? {};
  const views = Object.entries(file.workspaces).flatMap(([key, e]): LeadView[] => {
    if (e.state === 'armed' && !maybePaused(paused, key)) return [];
    const state = e.state === 'armed' ? 'paused' : e.state;
    const begun = state === 'paused' && starting.has(key);
    const at = state === 'cloud' ? (e.since ?? null) : state === 'paused' && !begun && file.answeredAt ? file.answeredAt + takeoverAfterMs : null;
    const card = cards[key];
    if (card?.pending) return [{ path: e.path, state, at, note: card.note, paths: card.paths, release: card.release, pending: true }];
    const word = state === 'cloud' || state === 'paused' ? notes.word(key) : undefined;
    const why = word?.why;
    // While the cloud leads, "still working there" is not news: the banner says it comes back when done.
    const quiet = state === 'cloud' && handback?.working(e.path) === true;
    const note = (state === 'cloud' || state === 'kept') && !quiet ? handback?.why(e.path) : undefined;
    const stuck = state === 'cloud' && handback?.stuck(e.path) === true;
    return [{ path: e.path, state, at, ...(why ? { why } : {}), ...(state === 'paused' && !begun && word?.queued ? { queued: true, ...(word.hourly ? { hourly: true } : {}) } : {}), ...(note ? { note } : {}), ...(begun ? { starting: true } : {}), ...(stuck ? { stuck: true } : {}) }];
  });
  const listed = new Set(views.map((v) => fenceKey(v.path)));
  for (const [key, card] of Object.entries(cards)) {
    if (!listed.has(key)) views.push({ path: card.path, state: 'returned', at: card.since, note: card.note, paths: card.paths, release: card.release });
    listed.add(key);
  }
  // A cloud-made return that keeps failing: the cloud still runs it (`cloud`), and there is nothing to press (`pending`).
  for (const s of handback?.unfinished() ?? []) {
    if (listed.has(fenceKey(s.path))) continue;
    views.push({ path: s.path, state: 'cloud', at: null, note: stalledNote(s.why), born: true, pending: true });
    listed.add(fenceKey(s.path));
  }
  return [...views, ...notes.others(listed)];
}
