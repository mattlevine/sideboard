/**
 * An automation's state between the owner Mac and its cloud
 * (docs/system/cloud-automations-state.md). After a Mac run that counted, the
 * set goes to the host. After the cloud ran, the cloud's alerts are delivered
 * first, then its set is written over the Mac's, before the Mac runs again.
 *
 * What comes back is untrusted bytes from a cloud run, landing in a folder a
 * script imports from: only the approved state files, only data, only when the
 * Mac's are as the cloud found them.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { dropState, holdState, holdsState, restoreState } from '../../orchestrator/command-state.js';
import { getCommandAutomation } from '../../store/command-automations.js';
import { appDataDir } from '../../store/paths.js';
import { writePrivateFile } from '../../store/private-file.js';
import { cloudRunsRecord } from '../../store/schedule-cloud.js';
import { fromB64url } from '../encoding.js';
import { hashOfFile, sourcesDigest, STATE_BYTES_MAX } from './grant.js';
import { asUpload, readGrantFiles } from './mac-grant.js';
import { NamedFileError, namedFileStamp, readNamedFile } from './named-files.js';
import { stateFileProblem } from './state-file-rule.js';
import type { AutomationFile, AutomationGrant } from './types.js';
import type { AutomationCommand, CloudStateSet } from './upload-wire.js';

export type MacStateDeps = {
  now: () => number;
  /** A run of this automation is going on this Mac. */
  running?: (id: string) => boolean;
  /**
   * Whether every alert the cloud host holds for this automation, asked now, is
   * in Needs you on this Mac. Until something answers, nothing is written.
   */
  alertsDelivered?: (id: string) => boolean | Promise<boolean>;
  privateDirs: () => string[];
  changed?: () => void;
  /** Which kind of automation it keeps; command automations unless said. */
  subject?: StateSubject;
};

/** What an approval says of the state: a command grant, or a prompt spec's files. */
export type StateGrant = Pick<AutomationGrant, 'id' | 'stateFiles' | 'sourceFiles' | 'home'>;

/** What differs between the kinds. */
export type StateSubject = {
  /** The state files the automation names now. */
  named: (id: string) => readonly string[];
  /** A run of it is claimed on this Mac and not finished. */
  claimed: (id: string) => boolean;
  /** It is approved, with state files: a counted run of it has something to send. */
  counts: (id: string) => boolean;
};

const commandSubject: StateSubject = {
  named: (id) => getCommandAutomation(id)?.stateFiles ?? [],
  claimed: (id) => Boolean(getCommandAutomation(id)?.pendingRun),
  counts: (id) => {
    const record = cloudRunsRecord(id);
    return Boolean(record?.approval && !record.removed && record.approval.grant.stateFiles.length);
  },
};

/** The host, as this module needs it. */
export type StateLink = {
  send: (command: AutomationCommand) => Promise<void>;
  fetch: () => Promise<CloudStateSet | null>;
};

/**
 * `claimed`: called for the run about to start. `signal`: that run stopped
 * waiting. `held`: the number of the cloud set, as the host last listed it.
 */
export type StateTurn = { claimed?: boolean; signal?: AbortSignal; held?: number };

/** The poll is every 2 seconds, and a set can be megabytes: it is tried this often. */
const RETRY_MS = 30_000;

type Saved = {
  /** A counted Mac run whose set the host does not have yet. */
  countedAt?: number;
  /** The cloud set written here that the host has yet to hear of. */
  took?: number;
  /** The cloud set that will never be written here, and why. */
  left?: { seq: number; why: string };
  /** Files being written beside the state files: what a hard stop leaves of them is removed at the next start. */
  temps?: string[];
};

const stateBackPath = () => join(appDataDir(), 'automation-state.json');

function readAll(): Record<string, Saved> {
  const path = stateBackPath();
  if (!existsSync(path)) return {};
  try {
    return (JSON.parse(readFileSync(path, 'utf8')) ?? {}) as Record<string, Saved>;
  } catch {
    return {};
  }
}

function update(id: string, change: (row: Saved) => void): void {
  const all = readAll();
  const row = { ...all[id] };
  change(row);
  if (Object.keys(row).length) all[id] = row;
  else delete all[id];
  const tmp = `${stateBackPath()}.${process.pid}.tmp`;
  writePrivateFile(tmp, `${JSON.stringify(all)}\n`);
  renameSync(tmp, stateBackPath());
}

const saved = (id: string): Saved => readAll()[id] ?? {};

const TEMP_NAME = /^\.sideboard-cloud-[0-9a-f]{16}$/;

/** By the names written down, so no folder of the person's is listed. */
function sweepTemps(): void {
  for (const [id, row] of Object.entries(readAll())) {
    if (!row.temps) continue;
    for (const path of row.temps) {
      if (typeof path !== 'string' || !TEMP_NAME.test(basename(path))) continue;
      try {
        rmSync(path, { force: true });
      } catch {
        // A folder of that name, or one that cannot be written: left where it is.
      }
    }
    update(id, (saved) => void delete saved.temps);
  }
}

type Incoming = { path: string; bytes: Uint8Array; mtimeMs: number; mode: number; stamp: string };

/**
 * Each written beside its file, then all renamed over. The old set is held
 * meanwhile, as for a run: after a crash partway, the next launch puts it back.
 */
function replaceFiles(id: string, files: readonly Incoming[]): void {
  const temps = files.map((file): [string, string] => [join(dirname(file.path), `.sideboard-cloud-${randomBytes(8).toString('hex')}`), file.path]);
  // Written down before the first is made.
  update(id, (row) => void (row.temps = temps.map(([tmp]) => tmp)));
  try {
    for (const [index, file] of files.entries()) {
      const tmp = temps[index]![0];
      writeFileSync(tmp, file.bytes, { flag: 'wx', mode: 0o600 });
      chmodSync(tmp, file.mode);
      // The age the cloud's file had goes with it.
      utimesSync(tmp, Date.now() / 1000, Math.max(0, file.mtimeMs) / 1000);
    }
    if (files.some((file) => namedFileStamp(file.path) !== file.stamp)) {
      throw new Error('A state file changed while the cloud’s was being written');
    }
    holdState(id, files.map((file) => file.path));
    try {
      for (const [tmp, path] of temps) renameSync(tmp, path);
    } catch (err) {
      restoreState(id);
      dropState(id);
      throw err;
    }
    dropState(id);
  } finally {
    for (const [tmp] of temps) rmSync(tmp, { force: true });
    update(id, (row) => void delete row.temps);
  }
}

/** The cloud's set checked against this Mac, ready to write; or why it never will be. */
function checkSet(grant: StateGrant, current: readonly string[], set: CloudStateSet, privateDirs: string[]): Incoming[] | string {
  const named = [...grant.stateFiles].sort().join('\n');
  const paths = (list: ReadonlyArray<{ path: string }>) => list.map((f) => f.path).sort().join('\n');
  if ([...current].sort().join('\n') !== named) {
    return 'the automation names other state files now';
  }
  if (paths(set.files) !== named || paths(set.base) !== named) return 'it is not the set of files you approved';
  const sources = sourcesDigest(asUpload(readGrantFiles(grant, 'source', privateDirs)));
  if (!set.sources.length || set.sources.some((digest) => digest !== sources)) {
    return 'the cloud ran other source files than this Mac has';
  }
  let total = 0;
  const out: Incoming[] = [];
  for (const file of set.files) {
    const bytes = fromB64url(String(file.bytes));
    total += bytes.length;
    const problem = stateFileProblem(file.path, bytes);
    if (problem) return problem;
    if (total > STATE_BYTES_MAX) return 'the state files are over 5 MB together';
    if (!Number.isFinite(file.mtimeMs)) return 'a file is malformed';
    let here: ReturnType<typeof readNamedFile>;
    try {
      // Refuses a link, a hard link, an executable and a file that is gone.
      here = readNamedFile(file.path, { home: grant.home, role: 'state', maxBytes: STATE_BYTES_MAX, privateDirs });
    } catch (err) {
      if (err instanceof NamedFileError) return err.message;
      throw err;
    }
    const was = set.base.find((f) => f.path === file.path)!.sha256;
    if (hashOfFile({ bytes: here.bytes.toString('base64url') }) !== was) return `${file.path} changed on this Mac`;
    out.push({ path: file.path, bytes, mtimeMs: file.mtimeMs, mode: lstatSync(file.path).mode & 0o666, stamp: here.stamp });
  }
  return out;
}

export class MacStateFiles {
  /** When the poll may next send, or read, each automation's set. A run about to start never waits. */
  private readonly next = new Map<string, number>();
  private readonly subject: StateSubject;

  constructor(private readonly deps: MacStateDeps) {
    this.subject = deps.subject ?? commandSubject;
    try {
      sweepTemps();
    } catch (err) {
      console.error('cloud state leftovers:', err instanceof Error ? err.message : err);
    }
  }

  /** A new session: try everything again at once. */
  reset(): void {
    this.next.clear();
  }

  private early(key: string, turn: StateTurn): boolean {
    if (!turn.claimed && this.deps.now() < (this.next.get(key) ?? 0)) return true;
    this.next.set(key, this.deps.now() + RETRY_MS);
    return false;
  }

  /** A run on this Mac counted and its output is delivered: its set replaces the cloud's. */
  counted(id: string): void {
    if (!this.subject.counts(id)) return;
    update(id, (row) => {
      row.countedAt = this.deps.now();
      delete row.took;
      delete row.left;
    });
    this.next.delete(`send ${id}`);
    this.deps.changed?.();
  }

  unsent(id: string): boolean {
    return saved(id).countedAt !== undefined;
  }

  /** What the Cloud runs section adds while the cloud's state was left there. */
  note(id: string): string | null {
    const left = saved(id).left;
    return left
      ? `Your cloud’s state was not written to this Mac: ${left.why}. This Mac’s next run replaces it, so something may be reported twice.`
      : null;
  }

  forget(id: string): void {
    if (readAll()[id]) update(id, (row) => void (delete row.countedAt, delete row.took, delete row.left));
  }

  /** The state files may be mid-write, or waiting to be put back. */
  private busy(id: string, turn: StateTurn): boolean {
    if (turn.signal?.aborted || (!turn.claimed && this.deps.running?.(id))) return true;
    return holdsState(id) || this.subject.claimed(id);
  }

  /** What the host has yet to hear: a set written here, and the set of a counted run. */
  async send(grant: StateGrant, link: StateLink, turn: StateTurn = {}): Promise<void> {
    const { id } = grant;
    await this.confirm(id, link);
    const at = saved(id).countedAt;
    if (at === undefined || this.busy(id, turn) || this.early(`send ${id}`, turn)) return;
    const files: AutomationFile[] = asUpload(readGrantFiles(grant, 'state', this.deps.privateDirs()));
    await link.send({ cmd: 'state', id, files, ago: Math.max(0, this.deps.now() - at) });
    // A run that counted while it went keeps its own.
    update(id, (row) => {
      if (row.countedAt === at) delete row.countedAt;
    });
  }

  private async confirm(id: string, link: StateLink): Promise<void> {
    const seq = saved(id).took;
    if (seq === undefined) return;
    await link.send({ cmd: 'took', id, seq });
    update(id, (row) => {
      if (row.took === seq) delete row.took;
    });
  }

  private async delivered(id: string): Promise<boolean> {
    return (await this.deps.alertsDelivered?.(id)) === true;
  }

  /** Write the cloud's set here, if it may be. */
  async takeBack(grant: StateGrant, link: StateLink, turn: StateTurn = {}): Promise<void> {
    const { id } = grant;
    const { left, countedAt } = saved(id);
    if (countedAt !== undefined || (turn.held !== undefined && left?.seq === turn.held)) return;
    if (this.busy(id, turn) || this.early(`take ${id}`, turn) || !(await this.delivered(id))) return;
    const set = await link.fetch();
    if (set?.from !== 'cloud' || saved(id).left?.seq === set.seq) return;
    // Asked again now the set is read, so it covers every alert of the runs that made it.
    if (!(await this.delivered(id))) return;
    // Nothing waits from here to the last rename, so no run can start in between.
    if (this.busy(id, turn)) return;
    const checked = checkSet(grant, this.subject.named(id), set, this.deps.privateDirs());
    if (typeof checked === 'string') {
      update(id, (row) => void (row.left = { seq: set.seq, why: checked }));
      this.deps.changed?.();
      return;
    }
    replaceFiles(id, checked);
    update(id, (row) => {
      row.took = set.seq;
      delete row.left;
    });
    this.deps.changed?.();
    await this.confirm(id, link);
  }
}
