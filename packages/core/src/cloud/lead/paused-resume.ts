import type { LeadRow } from './wire.js';

/**
 * Whether turns paused here may go on under the host's answer (§25.3, F11): only
 * if nothing has run in the workspace since they were paused.
 *
 * The answer that first says so can come too late for the watchdog, which then
 * refuses to resume. The next beat names the new number, so the host forgets it
 * gave the workspace back (`resume`). This remembers it: the number it was
 * given back on stands for the one the turns were paused under.
 */
export class PausedResume {
  private readonly given = new Map<string, { paused: number; latest: number }>();

  allows(key: string, paused: number, row: LeadRow): boolean {
    const known = this.given.get(key);
    const unrun = known?.paused === paused ? [paused, known.latest] : [paused];
    if (!unrun.includes(row.epoch) && !(row.resume !== undefined && unrun.includes(row.resume))) return false;
    this.given.set(key, { paused, latest: row.epoch });
    return true;
  }

  /** Nothing is paused there any more; no key: anywhere. */
  forget(key?: string): void {
    if (key === undefined) this.given.clear();
    else this.given.delete(key);
  }
}
