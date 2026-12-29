/**
 * Keeps the cloud host's copy of each approved automation as the person
 * approved it (docs/system/cloud-automations-grant.md). It reads the named
 * files and nothing else. A changed set goes, signed, once it has been still
 * for 10 seconds; its hash goes at once, so a set that never arrives shows as
 * behind.
 */
import { listCommandAutomationsStrict, type CommandAutomation } from '../../store/command-automations.js';
import { cloudApprovalSealMatches, commandSealMatches } from '../../store/command-definition.js';
import { readCommandKeys } from '../../store/command-keys.js';
import { dropCloudRunsRecord, readCloudRuns, setCloudRunsHost, type CloudRunsRecord } from '../../store/schedule-cloud.js';
import type { CloudClient } from '../client/cloud-client.js';
import { sendInParts } from '../client/mirror-client.js';
import { MIRROR_PART_CHARS } from '../mirror-wire.js';
import { grantHash, hashOfFile, signSet, verifyGrant, versionOf } from './grant.js';
import { asUpload, privateDirs, readGrantFiles } from './mac-grant.js';
import { namedFileStamp } from './named-files.js';
import { AUTOMATIONS_FEATURE, type AutomationFile, type AutomationGrant } from './types.js';
import { UNREADABLE_VERSION, type AutomationCommand, type HostAutomationRow } from './upload-wire.js';

export const STILL_MS = 10_000;

export interface MacSyncDeps {
  client: () => CloudClient | null;
  /** The Mac's cloud state folder. */
  dir: () => string;
  now?: () => number;
  /** How long a set must be unchanged (tests shorten it). */
  stillMs?: number;
  /** A run of this automation is going on this Mac, so its state is mid-write. */
  running?: (id: string) => boolean;
  changed?: () => void;
}

/** What this Mac saw of one file, and when it saw the content change. */
type Seen = { sha256: string; changedAt: number };
type Sources = {
  grant: string;
  stamps: string;
  files: AutomationFile[];
  hashes: Array<{ path: string; sha256: string }>;
  version: string;
  changedMs: number;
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
  readonly problems = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  private queued: Promise<void> | null = null;

  constructor(private readonly deps: MacSyncDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get still(): number {
    return this.deps.stillMs ?? STILL_MS;
  }

  /** A new session: ask the host again what it holds. */
  reset(): void {
    this.supported = null;
    this.listed = false;
    this.sentKeys.clear();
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

  /** Before a sleep or a quit: what is still goes now, and of what is not, only its hash. */
  flush(): Promise<void> {
    return this.pass();
  }

  /** Whether a quit has anything to tell the host first. Reads the files now. */
  pending(): boolean {
    const client = this.deps.client();
    if (!client?.role || client.hold || !this.supported) return false;
    return readCloudRuns().rows.some((record) => {
      const held = this.rows.get(record.id);
      if (record.removed) return Boolean(held);
      const grant = this.approved(client, record);
      if (!grant) return false;
      if (!held || held.grantHash !== grantHash(grant)) return true;
      try {
        const now = this.sources(record.id, grant);
        if (now.version !== held.macVersion) return true;
        return now.version !== held.version && this.isStill(record.id, now);
      } catch {
        return held.macVersion !== UNREADABLE_VERSION;
      }
    });
  }

  private approved(client: CloudClient, record: CloudRunsRecord): AutomationGrant | null {
    if (!record.approval || !client.hostKey || !cloudApprovalSealMatches(record.approval.sig, record.seal)) return null;
    const grant = verifyGrant(record.approval, { signer: client.device.publicKey, host: client.hostKey });
    return grant && grant.id === record.id ? grant : null;
  }

  private async run(): Promise<void> {
    const client = this.deps.client();
    if (!client?.role || client.hold || !client.hostKey) return;
    if (this.supported === null) await this.ask(client);
    if (!this.supported) return;
    const records = readCloudRuns().rows;
    if (!records.length) return;
    if (!this.listed) await this.list(client);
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
  }

  /** The host says whether it runs automations; until it does, nothing about them is sent or shown. */
  private async ask(client: CloudClient): Promise<void> {
    const reply = await client.request({ type: 'status' }, ['status']);
    this.supported = Array.isArray(reply.features) && reply.features.includes(AUTOMATIONS_FEATURE);
    if (setCloudRunsHost(this.supported ? client.hostKey : null)) this.deps.changed?.();
  }

  private async list(client: CloudClient): Promise<void> {
    const reply = await client.request({ type: 'automation-list' }, ['automation-rows', 'held']);
    if (reply.type === 'held') throw new Error('your cloud host is waiting for one of your devices');
    this.rows = new Map((reply.rows as HostAutomationRow[]).map((row) => [row.id, row]));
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
    const next = new Map(
      now.hashes.map(({ path, sha256 }): [string, Seen] => {
        const was = last?.get(path);
        const changedAt = was && was.sha256 !== sha256 ? this.now() : (was?.changedAt ?? 0);
        return [path, { sha256, changedAt }];
      }),
    );
    this.seen.set(id, next);
    const changed = Math.max(now.changedMs, ...[...next.values()].map((file) => file.changedAt));
    return this.now() - changed >= this.still;
  }

  /** The source files of an approved grant, read again only when one of them changed. */
  private sources(id: string, grant: AutomationGrant): Sources {
    const stamps = grant.sourceFiles.map((path) => namedFileStamp(path) ?? '').join('|');
    const hash = grantHash(grant);
    const cached = this.cache.get(id);
    if (cached && cached.grant === hash && cached.stamps === stamps) return cached;
    const read = readGrantFiles(grant, 'source', privateDirs(this.deps.dir()));
    const files = asUpload(read);
    const hashes = files.map((f) => ({ path: f.path, sha256: hashOfFile(f) }));
    const next: Sources = {
      grant: hash,
      stamps,
      files,
      hashes,
      version: versionOf(grant, hashes),
      changedMs: Math.max(...read.map((f) => f.changedMs)),
    };
    this.cache.set(id, next);
    return next;
  }

  private async one(client: CloudClient, record: CloudRunsRecord, row: CommandAutomation | null): Promise<void> {
    const { id } = record;
    const held = this.rows.get(id) ?? null;
    if (record.removed || !row) {
      if (held) await this.send(client, id, { cmd: 'remove', id });
      dropCloudRunsRecord(id);
      this.forget(id);
      return;
    }
    // Stopping goes first, whatever state the files are in. Only a row the person saved can resume one.
    const paused = !row.enabled || (held?.paused === true && !commandSealMatches(row));
    if (held && held.paused !== paused) await this.send(client, id, { cmd: 'pause', id, paused });
    const grant = this.approved(client, record);
    if (!grant) throw new Error('Approve its cloud runs again');
    let now: Sources;
    try {
      now = this.sources(id, grant);
    } catch (err) {
      const since = this.unreadableSince.get(id) ?? this.now();
      this.unreadableSince.set(id, since);
      // A file being replaced is missing for a moment: only say so once it stays that way.
      if (held && held.macVersion !== UNREADABLE_VERSION && this.now() - since >= this.still) {
        await this.send(client, id, { cmd: 'seen', id, version: UNREADABLE_VERSION });
      }
      throw err;
    }
    this.unreadableSince.delete(id);
    const still = this.isStill(id, now);
    const sign = () =>
      signSet(client.device, { id, version: now.version, host: client.hostKey!, at: this.now() });

    if (!this.rows.get(id) || this.rows.get(id)!.grantHash !== grantHash(grant)) {
      // A new approval: the whole automation, with its state and keys.
      if (held && held.version !== now.version && held.macVersion !== now.version) {
        await this.send(client, id, { cmd: 'seen', id, version: now.version });
      }
      if (!still || this.deps.running?.(id)) return;
      const state = asUpload(readGrantFiles(grant, 'state', privateDirs(this.deps.dir())));
      const keys = this.keysFor(grant);
      const missing = grant.keyNames.find((name) => !keys[name]);
      if (missing && !held) throw new Error(`Add a value for the key ${missing}`);
      await this.send(client, id, {
        cmd: 'put',
        approval: record.approval!,
        set: sign(),
        files: [...now.files, ...state],
        keys,
        paused,
      });
      this.sentKeys.set(id, JSON.stringify(keys));
      return;
    }
    const holding = this.rows.get(id)!;
    if (holding.macVersion !== now.version) await this.send(client, id, { cmd: 'seen', id, version: now.version });
    if (holding.version !== now.version && still) {
      await this.send(client, id, { cmd: 'version', set: sign(), files: now.files });
    }
    const keys = this.keysFor(grant);
    const text = JSON.stringify(keys);
    if (Object.keys(keys).length && this.sentKeys.get(id) !== text) {
      await this.send(client, id, { cmd: 'keys', id, keys });
      this.sentKeys.set(id, text);
    }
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
  }
}
