/**
 * The state set of one automation as the cloud host keeps it
 * (docs/system/cloud-automations-state.md): who saved it, what the cloud
 * started from, and which source files its runs used. The Mac writes the
 * cloud's set back only if both still hold.
 */
import { fileHashes, sourcesDigest } from '../automation/grant.js';
import type { AutomationBundle, AutomationFile } from '../automation/types.js';
import type { CloudStateSet } from '../automation/upload-wire.js';

/** `at`: when it was saved, by this host's clock. */
export type HostStateRecord = CloudStateSet & { at: number };

/** For a set saved with no word of the files that made it: the Mac never writes it. */
export const UNKNOWN_SOURCES = 'unknown';

/** The Mac's set: the cloud starts from it. */
export function macState(previous: HostStateRecord | null, files: AutomationFile[], at: number): HostStateRecord {
  return { from: 'mac', seq: (previous?.seq ?? 0) + 1, base: fileHashes(files), sources: [], files, at };
}

/** A set a cloud run saved: what it started from stays. */
export function cloudState(previous: HostStateRecord | null, files: AutomationFile[], sources: string[], at: number): HostStateRecord {
  return {
    from: 'cloud',
    seq: (previous?.seq ?? 0) + 1,
    base: previous?.base ?? [],
    sources: [...new Set([...(previous?.sources ?? []), ...sources])],
    files,
    at,
  };
}

/** The Mac wrote set `seq` into its folder, so the cloud's next run starts from it. Null: that is not the set held. */
export function takenState(previous: HostStateRecord | null, seq: number): HostStateRecord | null {
  if (previous?.from !== 'cloud' || previous.seq !== seq) return null;
  return { ...previous, from: 'mac', base: fileHashes(previous.files), sources: [] };
}

/** Whether the set held is still the one this bundle carried. */
export function sameState(record: HostStateRecord, bundle: AutomationBundle): boolean {
  const key = (files: readonly AutomationFile[]) =>
    fileHashes(files)
      .map((f) => `${f.path}\0${f.sha256}`)
      .sort()
      .join('\n');
  return key(record.files) === key(bundle.files.filter((f) => f.role === 'state'));
}

/** The record with one more run that used `bundle`'s source files. */
export function ranWith(record: HostStateRecord, bundle: AutomationBundle): HostStateRecord {
  const digest = sourcesDigest(bundle.files);
  return record.sources.includes(digest) ? record : { ...record, sources: [...record.sources, digest] };
}
