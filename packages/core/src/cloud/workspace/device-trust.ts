import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeLogState, mergeLogs, parseLogEntry, type LogEntry, type LogState } from '../revocation-log.js';

/**
 * Which devices are the person's, as this workspace knows them
 * (docs/system/self-hosted-cloud.md §26.1, F2): the signed entries of the
 * revocation log, sent by the cloud host and checked here. The cloud host can
 * neither add a device (an `add-client` entry needs an enrolled device's
 * signature) nor bring a removed one back (entries are only ever added, and
 * this volume keeps every one it has seen). The bootstrap key that names the
 * owner is pinned the first time it arrives.
 */

type Kept = { bootstrap: string[]; entries: LogEntry[] };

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
    const incoming = (Array.isArray(entries) ? entries.slice(0, 5000) : []).flatMap((raw) => parseLogEntry(raw) ?? []);
    // Only what counts is kept: an entry from a key nobody enrolled cannot grow this file.
    const merged = mergeLogs(this.kept.entries, incoming);
    const { valid } = computeLogState(merged, { host: this.hostKey, bootstrapKeys: new Set(pinned) });
    this.kept = { bootstrap: pinned, entries: merged.filter((e) => valid.has(e.id)) };
    const file = join(this.dir, 'devices.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(this.kept), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  state(): LogState {
    return computeLogState(this.kept.entries, { host: this.hostKey, bootstrapKeys: new Set(this.kept.bootstrap) });
  }
}
