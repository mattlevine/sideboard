import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeLogState, mergeLogs, ownerBoundBootstrapValid, parseLogEntry, type LogEntry, type LogState } from '../revocation-log.js';

/**
 * Which devices are the person's, as this workspace knows them
 * (docs/system/self-hosted-cloud.md §26.1, F2): the signed entries of the
 * revocation log, sent by the cloud host and checked here. The cloud host can
 * neither add a device (an `add-client` entry needs an enrolled device's
 * signature) nor bring a removed one back: the list only grows, and this
 * volume keeps every entry it has counted. The bootstrap key that names the
 * owner is pinned the first time it arrives, and one owner entry is taken.
 */

type Kept = { bootstrap: string[]; entries: LogEntry[] };

/**
 * What the cloud host sends: the entries that say which devices are enrolled,
 * with committed owner entries only. A leftover from an interrupted pairing
 * would read as a second owner.
 */
export function deviceEntries(entries: LogEntry[], committed: ReadonlySet<string>): LogEntry[] {
  return entries.filter((e) => (e.kind === 'owner-bound' ? committed.has(e.id) : e.kind === 'add-client' || e.kind === 'remove-client' || e.kind === 'lock'));
}

export class DeviceTrust {
  private kept: Kept = { bootstrap: [], entries: [] };

  constructor(
    private readonly dir: string,
    /** The cloud host's identity key, pinned at this machine's creation. */
    private readonly hostKey: string,
  ) {
    const file = join(dir, 'devices.json');
    if (existsSync(file)) this.kept = JSON.parse(readFileSync(file, 'utf8')) as Kept;
  }

  merge(bootstrap: unknown, entries: unknown): void {
    const pinned = this.kept.bootstrap.length > 0 ? this.kept.bootstrap : Array.isArray(bootstrap) ? bootstrap.filter((k): k is string => typeof k === 'string').slice(0, 4) : [];
    const opts = { host: this.hostKey, bootstrapKeys: new Set(pinned) };
    let incoming = (Array.isArray(entries) ? entries.slice(0, 5000) : []).flatMap((raw) => parseLogEntry(raw) ?? []);
    // One owner entry, ever. A second would leave no owner at all, and then could become the only one.
    const held = new Set(this.kept.entries.map((e) => e.id));
    const owned = this.kept.entries.some((e) => e.kind === 'owner-bound');
    const offered = incoming.filter((e) => e.kind === 'owner-bound' && !held.has(e.id));
    const ambiguous = new Set(offered.filter((e) => ownerBoundBootstrapValid(e)).map((e) => e.device)).size > 1;
    if (owned || ambiguous) incoming = incoming.filter((e) => e.kind !== 'owner-bound');
    // Only what counts is added: an entry from a key nobody enrolled cannot grow this file. Nothing held is ever dropped.
    const { valid } = computeLogState(mergeLogs(this.kept.entries, incoming), opts);
    this.kept = { bootstrap: pinned, entries: mergeLogs(this.kept.entries, incoming.filter((e) => valid.has(e.id))) };
    const file = join(this.dir, 'devices.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(this.kept), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  state(): LogState {
    return computeLogState(this.kept.entries, { host: this.hostKey, bootstrapKeys: new Set(this.kept.bootstrap) });
  }
}
