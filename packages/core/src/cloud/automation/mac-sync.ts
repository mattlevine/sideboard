/**
 * Keeps the cloud host's copy of each approved automation as the person
 * approved it (docs/system/cloud-automations-grant.md). It reads the named
 * files and nothing else. A changed set goes, signed, once it has been still
 * for 10 seconds; its hash goes at once, so a set that never arrives shows as
 * behind. The host's copy of anything not approved here is paused or removed.
 * State goes both ways through `mac-state-files.ts`.
 */
import { listCommandAutomationsStrict, type CommandAutomation } from '../../store/command-automations.js';
import { cloudApprovalSealMatches, commandSealMatches, commandSealProblem } from '../../store/command-definition.js';
import { readCommandKeys } from '../../store/command-keys.js';
import { appDataDir } from '../../store/paths.js';
import {
  cloudRunsRecord,
  dropCloudRunsRecord,
  putCloudRunsRecord,
  readCloudRuns,
  setCloudRunsHost,
  type CloudRunsRecord,
} from '../../store/schedule-cloud.js';
import type { CloudClient } from '../client/cloud-client.js';
import { readMirrorReply, sendInParts } from '../client/mirror-client.js';
import { cloudHostApproved, readMacCloudState } from '../mac-state.js';
import { MIRROR_PART_CHARS } from '../mirror-wire.js';
import { grantHash, hashOfFile, signSet, verifyGrant, versionOf } from './grant.js';
import { asUpload, privateDirs, readGrantFiles } from './mac-grant.js';
import { rememberPromptRows } from './mac-prompt-source.js';
import { MacStateFiles, type MacStateDeps, type StateLink, type StateTurn } from './mac-state-files.js';
import { namedFileStamp } from './named-files.js';
import type { HostPromptRow } from './prompt-types.js';
import { AUTOMATIONS_FEATURE, type AutomationFile, type AutomationGrant } from './types.js';
import {
  NEWER_SET,
  STALE_APPROVAL,
  UNREADABLE_VERSION,
  type AutomationCommand,
  type CloudStateSet,
  type HostAutomationRow,
} from './upload-wire.js';

export const STILL_MS = 10_000;
/** How long a run about to start waits for the cloud's state. */
export const BEFORE_RUN_MS = 30_000;
/** Far past the largest set, so a host cannot feed parts for ever. */
const STATE_PARTS_MAX = 100;

export interface MacSyncDeps {
  client: () => CloudClient | null;
  /** The Mac's cloud state folder. */
  dir: () => string;
  now?: () => number;
  /** How long a set must be unchanged (tests shorten it). */
  stillMs?: number;
  /** A run of this automation is going on this Mac, so its state is mid-write. */
  running?: (id: string) => boolean;
  /** As {@link MacStateDeps.alertsDelivered}: until something answers, no state is written here. */
  alertsDelivered?: MacStateDeps['alertsDelivered'];
  changed?: () => void;
  /** What else goes over the same commands, in the same pass (mac-responder-sync.ts). */
  also?: {
    listed(responders: unknown, prompts: unknown): void;
    /** Ask the host for its rows again, though nothing was sent. */
    wantsList?(): boolean;
    /** `manages`: as for {@link MacAutomationSync.removeUnknown}, rows this copy has no record of are its to remove. */
    run(client: CloudClient, held: (id: string) => boolean, manages: boolean): Promise<void>;
    owes(): boolean;
    /** The newest time the host has for one of these, which the next approval signs past. */
    newest?(): number;
  };
}

/** What this Mac saw of one file, and when it saw the content change. */
type Seen = { sha256: string; changedAt: number };
/** The cloud's state set of one automation, of either kind. */
export async function fetchCloudState(client: CloudClient, id: string): Promise<CloudStateSet | null> {
  let text = '';
  for (let part = 0; part < STATE_PARTS_MAX; part += 1) {
    const reply = await readMirrorReply(client, { type: 'automation-state', id, part }, 'automation-state');
    if (reply.id !== id || reply.part !== part || typeof reply.text !== 'string') throw new Error('an answer to another request');
    text += reply.text;
    if (reply.last === true) return JSON.parse(text) as CloudStateSet | null;
  }
  throw new Error('your cloud host sent a state that does not end');
}

type Sources = {
  grant: string;
  stamps: string;
  files: AutomationFile[];
  hashes: Array<{ path: string; sha256: string; changedMs: number }>;
  version: string;
};

export class MacAutomationSync {
  private rows = new Map<string, HostAutomationRow>();
  /** Null until the host was asked in this session. */
  private supported: boolean | null = null;
  private listed = false;
  private readonly seen = new Map<string, Map<string, Seen>>();
  private readonly unreadableSince = new Map<string, number>();
  private readonly cache = new Map<string, Sources>();
  /** In memory only: key values are never written or hashed to disk, so each start sends them once. */
  private readonly sentKeys = new Map<string, string>();
  /** What the host refused as old, so it is not uploaded again and again: an approval, or one set under it. */
  private readonly refused = new Set<string>();
  /** The newest time the host holds. Null until it has said. */
  private newest: number | null = null;
  readonly problems = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  private queued: Promise<void> | null = null;
  readonly state: MacStateFiles;

  constructor(private readonly deps: MacSyncDeps) {
    this.state = new MacStateFiles({
      now: () => this.now(),
      running: deps.running,
      alertsDelivered: deps.alertsDelivered,
      privateDirs: () => privateDirs(deps.dir()),
      changed: () => deps.changed?.(),
    });
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get still(): number {
    return this.deps.stillMs ?? STILL_MS;
  }

  /**
   * The time to sign with: now, or just past the newest the host holds, so a
   * clock that was ahead does not get everything refused until it is caught up.
   * Null until the host has said what it holds.
   */
  signTime(): number | null {
    return this.newest === null ? null : this.next();
  }

  /** {@link signTime}, once the host has said what it holds: what goes in the same pass signs with it. */
  next(): number {
    return Math.max(this.now(), (this.newest ?? 0) + 1, (this.deps.also?.newest?.() ?? 0) + 1);
  }

  private saw(...times: number[]): void {
    this.newest = Math.max(this.newest ?? 0, ...times.filter((at) => Number.isSafeInteger(at)));
  }

  /** A new session: ask the host again what it holds. */
  reset(): void {
    this.supported = null;
    this.listed = false;
    this.sentKeys.clear();
    this.state.reset();
  }

  /** Locked, or the host was removed: nothing about it is shown until a host says again that it runs automations. */
  hostGone(): void {
    this.reset();
    this.rows.clear();
    this.newest = null; // another host has its own
    setCloudRunsHost(null);
    this.deps.changed?.();
  }

  hostRow(id: string): HostAutomationRow | null {
    return this.rows.get(id) ?? null;
  }

  /** One look at everything, after whatever is already going. Calls made meanwhile share it. */
  pass(): Promise<void> {
    this.queued ??= this.chain.then(() => {
      this.queued = null;
      return this.run();
    });
    this.chain = this.queued.catch(() => undefined);
    return this.queued;
  }

  /**
   * Before this Mac runs it: what it has yet to send goes, and what the cloud
   * saw is written here. Never longer than {@link BEFORE_RUN_MS}, and it never
   * stops the run: with nothing written, the Mac runs on its own state.
   */
  beforeRun(id: string, waitMs = BEFORE_RUN_MS): Promise<void> {
    const client = this.deps.client();
    if (!client?.role || client.hold || !client.hostKey || !client.isOpen() || !client.hostOnline) return Promise.resolve();
    const stop = new AbortController();
    return this.turn(
      async (signal) => {
        if (!this.owner()) return;
        if (this.supported === null) await this.ask(client);
        const record = cloudRunsRecord(id);
        const grant = this.supported && record && !record.removed ? this.approved(client, record) : null;
        if (grant) await this.syncState(client, grant, { claimed: true, signal });
      },
      (err) => this.problems.set(id, err instanceof Error ? err.message : String(err)),
      waitMs,
      stop,
    );
  }

  /** Work that must not cross a pass, waited for at most `waitMs`: then it is told to stop, and the caller goes on. */
  turn(work: (signal: AbortSignal) => Promise<void>, failed: (err: unknown) => void, waitMs = BEFORE_RUN_MS, stop = new AbortController()): Promise<void> {
    const queued = this.chain.then(() => (stop.signal.aborted ? undefined : work(stop.signal)));
    this.chain = queued.catch(() => undefined);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        stop.abort();
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      void queued.then(done, (err: unknown) => {
        failed(err);
        done();
      });
    });
  }

  private async syncState(client: CloudClient, grant: AutomationGrant, turn: StateTurn = {}): Promise<void> {
    if (!grant.stateFiles.length) return;
    const { id } = grant;
    const link: StateLink = { send: (command) => this.send(client, id, command), fetch: () => fetchCloudState(client, id) };
    await this.state.send(grant, link, turn);
    // Before a run the host is asked afresh: its rows may be from before the cloud ran.
    const held = this.rows.get(id)?.cloudState ?? undefined;
    if (turn.claimed) await this.state.takeBack(grant, link, turn);
    else if (held !== undefined) await this.state.takeBack(grant, link, { held });
  }

  /** Before a sleep or a quit: what is still goes now, and of what is not, only its hash. */
  flush(): Promise<void> {
    return this.pass();
  }

  /** Whether a quit has anything to tell the host first. Reads the files now. */
  pending(): boolean {
    const client = this.deps.client();
    if (!client?.role || client.hold || !this.supported || !this.owner()) return false;
    try {
      const records = readCloudRuns().rows;
      if (this.manages() && [...this.rows.keys()].some((id) => !records.some((record) => record.id === id))) return true;
      if (this.deps.also?.owes()) return true;
      const automations = new Map(listCommandAutomationsStrict().map((row) => [row.id, row]));
      return records.some((record) => this.owes(client, record, automations.get(record.id) ?? null));
    } catch {
      return false; // never holds up a quit
    }
  }

  private owes(client: CloudClient, record: CloudRunsRecord, row: CommandAutomation | null): boolean {
    if (record.removed || !row) return true; // the host has yet to hear of the stop
    const held = this.rows.get(record.id) ?? null;
    const grant = this.approved(client, record);
    if (held && held.paused !== this.toPause(held, row, grant)) return true;
    if (!grant) return false;
    if (held && this.state.unsent(record.id)) return true;
    const { sig, at } = record.approval!;
    const stale = this.refused.has(sig);
    if (!stale && (!held || held.grantHash !== grantHash(grant) || held.approvedAt !== at)) return true;
    if (!held) return false;
    try {
      const now = this.sources(record.id, grant);
      if (now.version !== held.macVersion) return true;
      const unsent = !stale && !this.refused.has(`${sig} ${now.version}`) && now.version !== held.version;
      return unsent && this.isStill(record.id, now);
    } catch {
      return held.macVersion !== UNREADABLE_VERSION;
    }
  }

  private owner(): boolean {
    return cloudHostApproved(this.deps.dir());
  }

  /**
   * The one copy of Sideboard on this Mac that approved. Another, with its own
   * data (a development build), has no record of those rows and must leave them.
   */
  private manages(): boolean {
    return readMacCloudState(this.deps.dir()).automationsHome === appDataDir();
  }

  /** Turned off here, or nothing here approves it. Only a row the person saved resumes a paused copy. */
  private toPause(held: HostAutomationRow, row: CommandAutomation, grant: AutomationGrant | null): boolean {
    return !row.enabled || !grant || (held.paused && !commandSealMatches(row));
  }

  private approved(client: CloudClient, record: CloudRunsRecord): AutomationGrant | null {
    if (!record.approval || !client.hostKey || !cloudApprovalSealMatches(record.approval.sig, record.seal)) return null;
    const grant = verifyGrant(record.approval, { signer: client.device.publicKey, host: client.hostKey });
    return grant && grant.id === record.id ? grant : null;
  }

  private async run(): Promise<void> {
    const client = this.deps.client();
    if (!client?.role || client.hold || !client.hostKey) return;
    if (this.supported === null) this.ask(client);
    if (!this.supported) return;
    if (setCloudRunsHost(client.hostKey)) this.deps.changed?.(); // the record file may have gone
    // Only the Mac that set up the cloud is answered: another would be refused, and audited, every pass.
    if (!this.owner()) return;
    if (!this.listed || this.deps.also?.wantsList?.()) await this.list(client);
    const records = readCloudRuns().rows;
    const automations = new Map(listCommandAutomationsStrict().map((row) => [row.id, row]));
    for (const record of records) {
      const before = this.problems.get(record.id);
      try {
        await this.one(client, record, automations.get(record.id) ?? null);
        this.problems.delete(record.id);
      } catch (err) {
        this.problems.set(record.id, err instanceof Error ? err.message : String(err));
      }
      if (this.problems.get(record.id) !== before) this.deps.changed?.();
    }
    await this.removeUnknown(client);
    await this.deps.also?.run(client, (id) => this.rows.has(id), this.manages());
    this.remember();
  }

  /** Writes down which grant the host can run for each, for the claims (mac-source.ts). */
  private remember(): void {
    for (const record of readCloudRuns().rows) {
      const held = this.rows.get(record.id);
      const can = held?.ready && !held.paused ? held.grantHash : null;
      const grant = [record.approval?.grant, record.hostGrant].find((g) => g && can && grantHash(g) === can) ?? null;
      if (JSON.stringify(grant) !== JSON.stringify(record.hostGrant ?? null)) putCloudRunsRecord({ ...record, hostGrant: grant });
    }
  }

  /** Rows this Mac has no record of (the file was lost): their keys must not stay on the host. */
  private async removeUnknown(client: CloudClient): Promise<void> {
    if (!this.manages()) return;
    for (const id of [...this.rows.keys()]) {
      if (readCloudRuns().rows.some((record) => record.id === id)) continue;
      await this.send(client, id, { cmd: 'remove', id, at: this.next() });
      this.forget(id);
    }
  }

  /** The host says whether it runs automations; until it does, nothing about them is sent or shown. */
  private ask(client: CloudClient): void {
    this.supported = client.hostLists.includes(AUTOMATIONS_FEATURE);
    if (setCloudRunsHost(this.supported ? client.hostKey : null)) this.deps.changed?.();
  }

  private async list(client: CloudClient): Promise<void> {
    const reply = await client.request({ type: 'automation-list' }, ['automation-rows', 'held']);
    if (reply.type === 'held') throw new Error('your cloud host is waiting for one of your devices');
    this.rows = new Map((reply.rows as HostAutomationRow[]).map((row) => [row.id, row]));
    this.saw(Number(reply.newest));
    this.deps.also?.listed(reply.responders, reply.prompts);
    if (this.manages()) rememberPromptRows((reply.prompts ?? []) as HostPromptRow[]);
    this.listed = true;
    this.deps.changed?.();
  }

  private async send(client: CloudClient, id: string, command: AutomationCommand): Promise<void> {
    const text = JSON.stringify(command);
    const parts: string[] = [];
    for (let at = 0; at < text.length; at += MIRROR_PART_CHARS) parts.push(text.slice(at, at + MIRROR_PART_CHARS));
    try {
      const row = (await sendInParts(client, { type: 'automation-part', ok: 'automation-ok' }, parts)) as HostAutomationRow | null;
      if (row) this.rows.set(id, row);
      else this.rows.delete(id);
      if (row) this.saw(row.approvedAt, row.setAt);
      if (command.cmd === 'remove') this.saw(command.at);
      this.deps.changed?.();
    } catch (err) {
      this.listed = false; // what the host holds is not known now
      throw err;
    }
  }

  /**
   * Unchanged for 10 seconds, by the files' own times and by when this Mac saw
   * a content change. Looking records it. Approving again changes no file.
   */
  private isStill(id: string, now: Sources): boolean {
    const last = this.seen.get(id);
    const clock = this.now();
    let still = true;
    const next = new Map(
      now.hashes.map(({ path, sha256, changedMs }): [string, Seen] => {
        const was = last?.get(path);
        // A file dated ahead of the clock says nothing: it is timed from when this Mac first saw it.
        const dated = changedMs <= clock;
        // Never later than now: a change seen while the clock was ahead must not wait for it to catch up.
        const changedAt = Math.min(clock, was && was.sha256 !== sha256 ? clock : (was?.changedAt ?? (dated ? 0 : clock)));
        if (clock - Math.max(changedAt, dated ? changedMs : 0) < this.still) still = false;
        return [path, { sha256, changedAt }];
      }),
    );
    this.seen.set(id, next);
    return still;
  }

  /** The source files of an approved grant, read again only when one of them changed. */
  private sources(id: string, grant: AutomationGrant): Sources {
    const stamps = grant.sourceFiles.map((path) => namedFileStamp(path) ?? '').join('|');
    const hash = grantHash(grant);
    const cached = this.cache.get(id);
    if (cached && cached.grant === hash && cached.stamps === stamps) return cached;
    const read = readGrantFiles(grant, 'source', privateDirs(this.deps.dir()));
    const files = asUpload(read);
    const hashes = read.map((f, i) => ({ path: f.path, sha256: hashOfFile(files[i]!), changedMs: f.changedMs }));
    const next: Sources = {
      grant: hash,
      stamps,
      files,
      hashes,
      version: versionOf(grant, hashes),
    };
    this.cache.set(id, next);
    return next;
  }

  private async one(client: CloudClient, record: CloudRunsRecord, row: CommandAutomation | null): Promise<void> {
    const { id } = record;
    const held = this.rows.get(id) ?? null;
    if (record.removed || !row) {
      // Sent even when the host holds nothing: an approval from before it is then refused.
      // Past the stopped approval too: the host may never have had it.
      await this.send(client, id, { cmd: 'remove', id, at: Math.max(this.next(), record.signedAt + 1) });
      dropCloudRunsRecord(id);
      this.forget(id);
      return;
    }
    // Stopping goes first, whatever state the files are in.
    const grant = this.approved(client, record);
    const paused = held ? this.toPause(held, row, grant) : !row.enabled;
    if (held && held.paused !== paused) await this.send(client, id, { cmd: 'pause', id, paused });
    if (!grant) throw new Error(commandSealProblem() ?? 'Approve its cloud runs again');
    const approval = record.approval!;
    let now: Sources;
    try {
      now = this.sources(id, grant);
    } catch (err) {
      const since = Math.min(this.now(), this.unreadableSince.get(id) ?? this.now());
      this.unreadableSince.set(id, since);
      // A file being replaced is missing for a moment: only say so once it stays that way.
      if (held && held.macVersion !== UNREADABLE_VERSION && this.now() - since >= this.still) {
        await this.send(client, id, { cmd: 'seen', id, version: UNREADABLE_VERSION });
      }
      throw err;
    }
    this.unreadableSince.delete(id);
    const still = this.isStill(id, now);
    const sign = () => signSet(client.device, { id, version: now.version, host: client.hostKey!, at: this.next() });
    // One upload of a set. What the host calls old is not sent again.
    const oneSet = `${approval.sig} ${now.version}`;
    const upload = async (command: AutomationCommand) => {
      try {
        await this.send(client, id, command);
      } catch (err) {
        const why = err instanceof Error ? err.message : '';
        if (why.includes(STALE_APPROVAL)) this.refused.add(approval.sig);
        if (why.includes(NEWER_SET)) this.refused.add(oneSet);
        throw err;
      }
    };
    const stale = () => new Error(`Approve its cloud runs again: ${STALE_APPROVAL}`);

    const current = this.rows.get(id);
    if (!current || current.grantHash !== grantHash(grant) || current.approvedAt !== approval.at) {
      // A new approval: the whole automation, with its state and keys.
      if (held && held.macVersion !== now.version) {
        await this.send(client, id, { cmd: 'seen', id, version: now.version });
      }
      // Its edits are still told to the host above, so the cloud shows as behind.
      if (this.refused.has(approval.sig)) throw stale();
      if (this.refused.has(oneSet)) throw new Error(NEWER_SET);
      if (!still || this.deps.running?.(id)) return;
      const state = asUpload(readGrantFiles(grant, 'state', privateDirs(this.deps.dir())));
      const keys = this.keysFor(grant);
      const missing = grant.keyNames.find((name) => !keys[name]);
      if (missing && !held) throw new Error(`Add a value for the key ${missing}`);
      await upload({ cmd: 'put', approval, set: sign(), files: [...now.files, ...state], keys, paused });
      this.sentKeys.set(id, JSON.stringify(keys));
      return;
    }
    const holding = this.rows.get(id)!;
    if (holding.macVersion !== now.version) await this.send(client, id, { cmd: 'seen', id, version: now.version });
    if (holding.version !== now.version && still) {
      if (this.refused.has(oneSet)) throw new Error(NEWER_SET);
      await upload({ cmd: 'version', set: sign(), files: now.files });
    }
    const keys = this.keysFor(grant);
    const text = JSON.stringify(keys);
    if (Object.keys(keys).length && this.sentKeys.get(id) !== text) {
      await this.send(client, id, { cmd: 'keys', id, keys });
      this.sentKeys.set(id, text);
    }
    await this.syncState(client, grant);
  }

  /** The approved key names only, from this automation's own keys. */
  private keysFor(grant: AutomationGrant): Record<string, string> {
    const saved = readCommandKeys(grant.id);
    return Object.fromEntries(grant.keyNames.flatMap((name) => (saved[name] ? [[name, saved[name]!]] : [])));
  }

  private forget(id: string): void {
    this.seen.delete(id);
    this.cache.delete(id);
    this.sentKeys.delete(id);
    this.unreadableSince.delete(id);
    this.problems.delete(id);
    this.state.forget(id);
  }
}
