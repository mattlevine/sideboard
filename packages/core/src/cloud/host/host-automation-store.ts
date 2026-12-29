/**
 * The cloud host's copy of the approved automations
 * (docs/system/cloud-automations-grant.md), under `/data/automations/`: the
 * signed approval, one set of the source files, the state set and the keys,
 * each AES-256-GCM under its own key. The host stores bytes; it runs none of
 * them. Only the owner Mac writes. Anything that does not match the owner's
 * signature is not ready, and a host that is not serving releases no key.
 *
 * `automation-floor.json` holds how new the newest approval and set were, per
 * automation. It outlives a remove and Lock, so an older one never comes back.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLOUD_FILES_MAX,
  grantHash,
  KEY_VALUE_MAX_CHARS,
  SOURCE_BYTES_MAX,
  sourceHashes,
  STATE_BYTES_MAX,
  verifyGrant,
  verifySet,
  versionOf,
} from '../automation/grant.js';
import { stateFileProblem } from '../automation/state-file-rule.js';
import type {
  AutomationBundle,
  AutomationFile,
  AutomationFileRole,
  AutomationGrant,
  AutomationRunResult,
} from '../automation/types.js';
import {
  NEWER_SET,
  STALE_APPROVAL,
  UNREADABLE_VERSION,
  type AutomationCommand,
  type CloudStateSet,
  type HostAutomationRow,
} from '../automation/upload-wire.js';
import type { SignedGrant } from '../automation/grant.js';
import { fromB64url } from '../encoding.js';
import { writeAtomic } from './audit-files.js';
import type { CloudHost } from './cloud-host.js';
import {
  cloudState,
  macState,
  ranWith,
  sameState,
  takenState,
  UNKNOWN_SOURCES,
  type HostStateRecord,
} from './host-automation-state.js';
import { hashName, MirrorFiles } from './host-mirror-store.js';

export const AUTOMATIONS_MAX = 50;
const STORE_MAX_BYTES = 256 * 1024 * 1024;

/** Why an upload was not taken. The message goes back to the Mac: it never quotes a file or a key. */
export class AutomationRefusal extends Error {}

/** `paused` is the Mac's wish; `phonePaused` a phone's stop, which only the Mac's own pause takes over. */
type GrantRecord = { approval: SignedGrant; macVersion: string; paused: boolean; phonePaused?: true };
/** An approved automation as the alerts watch it: ready to run or not. */
export type WatchedAutomation = { grant: AutomationGrant; paused: boolean; phonePaused: boolean; version: string | null; macVersion: string | null };
type SetRecord = { version: string; files: AutomationFile[] };
type Floor = { approvedAt: number; setAt: number; removed: boolean };

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((v, i) => v === [...b].sort()[i]);

/** The files of one role: exactly the ones approved, whole and within the cap. */
function checkFiles(grant: AutomationGrant, raw: unknown, role: AutomationFileRole): AutomationFile[] {
  const want = role === 'source' ? grant.sourceFiles : grant.stateFiles;
  const all = Array.isArray(raw) && raw.length <= CLOUD_FILES_MAX * 2 ? (raw as AutomationFile[]) : null;
  if (!all || !all.every((f) => f && (f.role === 'source' || f.role === 'state'))) throw new AutomationRefusal('not a file list');
  const files = all.filter((f) => f.role === role);
  if (!same(files.map((f) => String(f.path)), want)) {
    throw new AutomationRefusal(`the ${role} files are not the approved ones`);
  }
  let total = 0;
  return files.map((f) => {
    if (typeof f.bytes !== 'string' || !Number.isSafeInteger(f.mtimeMs)) throw new AutomationRefusal('a file is malformed');
    const bytes = fromB64url(f.bytes);
    total += bytes.length;
    if (total > (role === 'source' ? SOURCE_BYTES_MAX : STATE_BYTES_MAX)) {
      throw new AutomationRefusal(`the ${role} files are too large`);
    }
    if (role === 'state' && stateFileProblem(f.path, bytes)) {
      throw new AutomationRefusal('a state file holds data only');
    }
    return { path: f.path, role, mtimeMs: f.mtimeMs, bytes: f.bytes };
  });
}

/** The approved key names only. */
function pickKeys(grant: AutomationGrant, raw: unknown): Record<string, string> {
  const given = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(
    grant.keyNames.flatMap((name) => {
      const value = given[name];
      return typeof value === 'string' && value && value.length <= KEY_VALUE_MAX_CHARS ? [[name, value]] : [];
    }),
  );
}

export class HostAutomationStore {
  constructor(
    private readonly host: CloudHost,
    private readonly files: MirrorFiles,
  ) {}

  /** The approved automations that can run. */
  list(): AutomationGrant[] {
    return this.files.list('a').flatMap((name) => {
      const grant = this.readyGrant(`a/${name}`);
      return grant ? [grant] : [];
    });
  }

  watched(): WatchedAutomation[] {
    return this.files.list('a').flatMap((name) => {
      const found = this.grantAt(`a/${name}`);
      if (!found) return [];
      const { record, grant } = found;
      const version = this.files.json<SetRecord>(`a/${name}/set`)?.version ?? null;
      return [{ grant, paused: record.paused === true, phonePaused: record.phonePaused === true, version, macVersion: record.macVersion ?? null }];
    });
  }

  /** Held under the owner's approval and paused by neither the Mac nor a phone. */
  isOn(id: string): boolean {
    const found = this.grantAt(this.dir(id));
    return !!found && !found.record.paused && !found.record.phonePaused;
  }

  /** A phone's Pause. False when the host does not hold the automation. */
  pauseFromPhone(id: string): boolean {
    const dir = this.dir(id);
    const record = this.files.json<GrantRecord>(`${dir}/grant`);
    if (!record) return false;
    this.write(`${dir}/grant`, { ...record, phonePaused: true });
    return true;
  }

  /** The current set with the latest state, or null when it cannot run. No key values. */
  bundle(id: string): AutomationBundle | null {
    const dir = this.dir(id);
    const grant = this.readyGrant(dir);
    const set = grant && this.files.json<SetRecord>(`${dir}/set`);
    if (!grant || !set) return null;
    const state = this.stateAt(dir)?.files ?? [];
    return { grant, version: set.version, files: [...set.files, ...state] };
  }

  /** For putting into a run's request on this host. Null unless the host serves and the automation can run. */
  keyValue(id: string, name: string): string | null {
    if (this.host.hostState !== 'serving') return null;
    const dir = this.dir(id);
    const grant = this.readyGrant(dir);
    if (!grant?.keyNames.includes(name)) return null;
    return this.files.json<Record<string, string>>(`${dir}/keys`)?.[name] ?? null;
  }

  /** The approval held, whether or not it can run now. */
  grant(id: string): AutomationGrant | null {
    return this.grantAt(this.dir(id))?.grant ?? null;
  }

  /** The run path's own records, encrypted beside the automations and gone with Lock. `null` deletes. */
  note<T>(name: string): T | null {
    return this.files.json<T>(name);
  }

  setNote(name: string, value: unknown): void {
    if (value === null) this.files.remove(name);
    else this.write(name, value);
  }

  noteNames(folder: string): string[] {
    return this.files.list(folder).map((file) => `${folder}/${file}`);
  }

  /** The state after a counted run in the cloud: all of the approved state files, as one set. */
  putState(id: string, files: AutomationFile[], sources: string[] = [UNKNOWN_SOURCES]): void {
    const dir = this.dir(id);
    const grant = this.grantAt(dir)?.grant;
    if (!grant) throw new AutomationRefusal('no such automation');
    this.write(`${dir}/state`, cloudState(this.stateAt(dir), checkFiles(grant, files, 'state'), sources, this.host.now()));
  }

  /**
   * After every cloud run that gave a result, with the bundle it ran: keeps the
   * state of a counted one. Returns why that state could not be kept, or null.
   * A set the Mac replaced during the run stays: this run says nothing of it.
   */
  keepRun(bundle: AutomationBundle, result: Pick<AutomationRunResult, 'counted' | 'state'>): string | null {
    const dir = this.dir(bundle.grant.id);
    const held = this.stateAt(dir);
    if (!this.grantAt(dir) || !held || !sameState(held, bundle)) return null;
    const ran = ranWith(held, bundle);
    this.write(`${dir}/state`, ran);
    if (!result.counted || !result.state) return null;
    try {
      this.putState(bundle.grant.id, result.state, ran.sources);
    } catch (err) {
      if (err instanceof AutomationRefusal) return err.message;
      throw err;
    }
    return null;
  }

  /** Why {@link keepRun} would not keep a counted run's state, or null. */
  stateProblem(grant: AutomationGrant, state: AutomationFile[] | null): string | null {
    if (!grant.stateFiles.length) return null;
    // The machine could not keep them, and the run's output says why.
    if (!state) return 'the run’s output says why';
    try {
      checkFiles(grant, state, 'state');
    } catch (err) {
      if (err instanceof AutomationRefusal) return err.message;
      throw err;
    }
    return null;
  }

  /** The set as the owner Mac reads it, or null. No keys. */
  stateSet(id: string): CloudStateSet | null {
    const held = this.stateAt(this.dir(id));
    if (!held) return null;
    const { at: _at, ...set } = held;
    return set;
  }

  private stateAt(dir: string): HostStateRecord | null {
    return this.files.json<HostStateRecord>(`${dir}/state`);
  }

  rows(): HostAutomationRow[] {
    return this.files.list('a').flatMap((name) => {
      const row = this.rowAt(`a/${name}`);
      return row ? [row] : [];
    });
  }

  /** The newest time taken for any approval, set or stop, removed automations included. The Mac signs past it. */
  newest(): number {
    return Math.max(0, ...Object.values(this.floors()).flatMap((floor) => [floor.approvedAt, floor.setAt]));
  }

  /** One command from the owner Mac; the automation's row after it, or null when it is gone. */
  apply(command: AutomationCommand): HostAutomationRow | null {
    if (command.cmd === 'put') return this.put(command);
    const id = command.cmd === 'version' ? String(command.set?.id) : String(command.id);
    const dir = this.dir(id);
    if (command.cmd === 'remove') {
      const floor = this.floor(id);
      const at = Number.isSafeInteger(command.at) ? command.at : 0;
      this.setFloor(id, { approvedAt: Math.max(floor?.approvedAt ?? 0, at), setAt: floor?.setAt ?? 0, removed: true });
      this.files.remove(dir);
      this.host.audit('automation-removed', { id: id.slice(0, 64) });
      return null;
    }
    const record = this.files.json<GrantRecord>(`${dir}/grant`);
    const found = this.grantAt(dir);
    if (!record) throw new AutomationRefusal('your cloud host does not hold this automation');
    if (command.cmd === 'pause') {
      // Stopping works whatever else is wrong with the record. The Mac turning it off takes over a phone's pause,
      // so turning it on again there resumes it.
      const { phonePaused, ...rest } = record;
      this.write(`${dir}/grant`, { ...rest, paused: command.paused === true, ...(phonePaused && command.paused !== true ? { phonePaused } : {}) });
    } else if (!found) {
      throw new AutomationRefusal('this approval is not the owner Mac’s: approve it again');
    } else if (command.cmd === 'seen') {
      const version = String(command.version);
      if (version !== UNREADABLE_VERSION && !/^[A-Za-z0-9_-]{43}$/.test(version)) throw new AutomationRefusal('not a version');
      this.write(`${dir}/grant`, { ...record, macVersion: version });
    } else if (command.cmd === 'state') {
      const files = checkFiles(found.grant, command.files, 'state');
      const held = this.stateAt(dir);
      const ago = Number.isFinite(command.ago) ? Math.max(0, command.ago) : 0;
      // A state the cloud saved after the Mac's run is the newer one.
      if (held?.from !== 'cloud' || held.at <= this.host.now() - ago) {
        this.write(`${dir}/state`, macState(held, files, this.host.now()));
      }
    } else if (command.cmd === 'took') {
      const taken = takenState(this.stateAt(dir), command.seq);
      if (taken) this.write(`${dir}/state`, taken);
    } else if (command.cmd === 'keys') {
      const keys = this.files.json<Record<string, string>>(`${dir}/keys`) ?? {};
      this.write(`${dir}/keys`, pickKeys(found.grant, { ...keys, ...command.keys }));
    } else if (command.cmd === 'version') {
      const { set, setAt } = this.checkSet(command.set, found.grant, command.files);
      const floor = this.floor(id) ?? { approvedAt: record.approval.at, removed: false };
      this.setFloor(id, { ...floor, setAt });
      this.write(`${dir}/set`, set);
      this.write(`${dir}/grant`, { ...record, macVersion: set.version });
      this.host.audit('automation-version', { id: found.grant.id });
    } else {
      throw new AutomationRefusal('unknown automation command');
    }
    return this.rowAt(dir);
  }

  private put(command: Extract<AutomationCommand, { cmd: 'put' }>): HostAutomationRow | null {
    const grant = verifyGrant(command.approval, this.owner());
    if (!grant) throw new AutomationRefusal('this approval is not signed by the owner Mac');
    const dir = this.dir(grant.id);
    if (!this.files.json(`${dir}/grant`) && this.rows().length >= AUTOMATIONS_MAX) {
      throw new AutomationRefusal(`your cloud host holds at most ${AUTOMATIONS_MAX} automations`);
    }
    const at = command.approval.at;
    const floor = this.floor(grant.id);
    if (floor && (at < floor.approvedAt || (at === floor.approvedAt && floor.removed))) {
      throw new AutomationRefusal(STALE_APPROVAL);
    }
    const { set, setAt } = this.checkSet(command.set, grant, command.files);
    // The host's own state is the newer once it has one for these files; otherwise the Mac's, complete.
    const held = this.stateAt(dir);
    const state =
      held && same(held.files.map((f) => f.path), grant.stateFiles)
        ? held
        : macState(held, checkFiles(grant, command.files, 'state'), this.host.now());
    const before = this.files.json<Record<string, string>>(`${dir}/keys`) ?? {};
    const keys = pickKeys(grant, { ...before, ...command.keys });
    if (grant.keyNames.some((name) => !keys[name])) throw new AutomationRefusal('a key has no value');
    // First, so a stop partway never leaves an older approval or set acceptable.
    this.setFloor(grant.id, { approvedAt: at, setAt, removed: false });
    this.write(`${dir}/keys`, keys);
    this.write(`${dir}/state`, state);
    this.write(`${dir}/set`, set);
    // A new approval does not undo a phone's pause.
    const phonePaused = this.files.json<GrantRecord>(`${dir}/grant`)?.phonePaused;
    // Written last: until here the old approval does not match the new set, so nothing runs half of each.
    this.write(`${dir}/grant`, {
      approval: { ...command.approval, grant },
      macVersion: set.version,
      paused: command.paused === true,
      ...(phonePaused && command.paused !== true ? { phonePaused } : {}),
    } satisfies GrantRecord);
    this.host.audit('automation-approved', { id: grant.id });
    return this.rowAt(dir);
  }

  /** The source files of one upload, under the owner's signature over exactly these contents. */
  private checkSet(raw: unknown, grant: AutomationGrant, files: unknown): { set: SetRecord; setAt: number } {
    const signed = verifySet(raw, this.owner());
    const sources = checkFiles(grant, files, 'source');
    const version = versionOf(grant, sourceHashes(sources));
    if (!signed || signed.id !== grant.id || signed.version !== version) {
      throw new AutomationRefusal('this set of files is not signed by the owner Mac for this approval');
    }
    if (signed.at <= (this.floor(grant.id)?.setAt ?? 0)) {
      throw new AutomationRefusal(NEWER_SET);
    }
    return { set: { version, files: sources }, setAt: signed.at };
  }

  private floorPath(): string {
    return join(this.host.store.dir, 'automation-floor.json');
  }

  private floors(): Record<string, Floor> {
    const path = this.floorPath();
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Record<string, Floor>) : {};
  }

  private floor(id: string): Floor | null {
    return this.floors()[hashName(id)] ?? null;
  }

  private setFloor(id: string, floor: Floor): void {
    if (this.host.store.stopped || this.host.locked) return;
    writeAtomic(this.floorPath(), JSON.stringify({ ...this.floors(), [hashName(id)]: floor }));
  }

  private owner(): { signer: string; host: string } {
    return { signer: this.host.state.owner ?? '', host: this.host.identity.publicKey };
  }

  private dir(id: string): string {
    return `a/${hashName(id)}`;
  }

  private grantAt(dir: string): { record: GrantRecord; grant: AutomationGrant } | null {
    const record = this.files.json<GrantRecord>(`${dir}/grant`);
    const grant = record && verifyGrant(record.approval, this.owner());
    return record && grant ? { record, grant } : null;
  }

  /** What the host does not hold for this approval. */
  private missing(dir: string, grant: AutomationGrant): string[] {
    const set = this.files.json<SetRecord>(`${dir}/set`);
    const state = this.stateAt(dir)?.files ?? [];
    const keys = this.files.json<Record<string, string>>(`${dir}/keys`) ?? {};
    return [
      ...(set && set.version === versionOf(grant, sourceHashes(set.files)) ? [] : ['set of the files']),
      ...(grant.stateFiles.every((path) => state.some((f) => f.path === path)) ? [] : ['complete state']),
      ...grant.keyNames.filter((name) => !keys[name]).map((name) => `value for ${name}`),
    ];
  }

  private readyGrant(dir: string): AutomationGrant | null {
    const found = this.grantAt(dir);
    if (!found || found.record.paused || found.record.phonePaused || this.missing(dir, found.grant).length) return null;
    return found.grant;
  }

  private rowAt(dir: string): HostAutomationRow | null {
    const record = this.files.json<GrantRecord>(`${dir}/grant`);
    if (!record) return null;
    const grant = verifyGrant(record.approval, this.owner());
    const missing = grant ? this.missing(dir, grant) : ['approval by this Mac'];
    const paused = record.paused === true;
    return {
      id: record.approval.grant.id,
      grantHash: grantHash(record.approval.grant),
      approvedAt: record.approval.at,
      setAt: this.floor(record.approval.grant.id)?.setAt ?? 0,
      version: this.files.json<SetRecord>(`${dir}/set`)?.version ?? null,
      macVersion: record.macVersion ?? null,
      paused,
      ready: !paused && missing.length === 0,
      missing,
      cloudState: this.cloudSeq(dir),
    };
  }

  private cloudSeq(dir: string): number | null {
    const held = this.stateAt(dir);
    return held?.from === 'cloud' ? held.seq : null;
  }

  private write(name: string, value: unknown): void {
    try {
      this.files.writeJson(name, value);
    } catch (err) {
      if (err instanceof Error && err.message.includes('is full')) {
        throw new AutomationRefusal('the automations on your cloud host are full');
      }
      throw err;
    }
  }
}

const stores = new WeakMap<CloudHost, HostAutomationStore>();

export function automationStore(host: CloudHost): HostAutomationStore {
  let store = stores.get(host);
  if (!store) {
    // A write queued before Lock must not put the copy, or a new key, back.
    const files = new MirrorFiles(
      join(host.store.dir, 'automations'),
      () => host.store.automationKey(),
      () => host.store.stopped || host.locked,
      STORE_MAX_BYTES,
    );
    store = new HostAutomationStore(host, files);
    stores.set(host, store);
  }
  return store;
}
