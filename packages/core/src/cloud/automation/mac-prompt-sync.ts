/**
 * Keeps the cloud host's copy of each approved prompt automation as the person
 * approved it (docs/system/cloud-automations-mac.md), in the same pass as the
 * command automations' (mac-sync.ts). Nothing goes to a host that does not
 * list `prompt-automations`, and nothing without an approval this app sealed.
 *
 * An edit to an approved file follows on its own once it has been still. An
 * edit that reaches further, or a change to the automation, waits for the
 * person: the cloud keeps running what was approved.
 */
import { cloudApprovalSealMatches } from '../../store/command-definition.js';
import type { ConnectorCloudChoices } from '../../store/connector-cloud-choices.js';
import { getSchedule, listSchedules, listSchedulesStrict } from '../../store/schedules.js';
import { dropPromptCloudRecord, promptCloudRecord, putPromptCloudRecord, readPromptCloudRecords } from '../../store/schedule-prompt-cloud.js';
import type { ScheduledTask } from '../../store/schedule-types.js';
import { restoreState, dropState } from '../../orchestrator/command-state.js';
import type { CloudClient } from '../client/cloud-client.js';
import { sendInParts } from '../client/mirror-client.js';
import type { ConnectionTokens } from '../connection-tokens.js';
import { MIRROR_PART_CHARS } from '../mirror-wire.js';
import { CLOUD_KEY_FOR, hashOfFile, signSet } from './grant.js';
import type { InventoryDeps } from './inventory/inventory-deps.js';
import { secretContentProblem } from './inventory/secret-content.js';
import { inventoryChanges } from './inventory/take-inventory.js';
import { privateDirs, asUpload } from './mac-grant.js';
import { tokenProblem } from './mac-prompt-approval.js';
import { rememberPromptRows } from './mac-prompt-source.js';
import { promptSpecChanges, sealedText } from './mac-prompt-spec.js';
import { readOnlyPaths, readRunFiles, uploadRunFiles } from './mac-run-files.js';
import { MacStateFiles, type StateGrant, type StateLink, type StateTurn } from './mac-state-files.js';
import { fetchCloudState } from './mac-state-fetch.js';
import { STILL_MS } from './mac-sync.js';
import { namedFileStamp } from './named-files.js';
import { promptSpecHash, promptVersionOf, verifyPromptSpec } from './prompt-spec.js';
import {
  PROMPT_AUTOMATIONS_FEATURE,
  type HostPromptRow,
  type PromptAutomationCommand,
  type PromptAutomationSpec,
  type PromptCloudRecord,
  type PromptTrialCommand,
} from './prompt-types.js';
import { connectionsOf } from './run-uses.js';
import type { AutomationFile } from './types.js';
import { NEWER_SET, STALE_APPROVAL, UNAPPROVED_VERSION, UNREADABLE_VERSION, type AutomationCommand } from './upload-wire.js';

/** How often the host is asked while a trial run is owed. */
const TRIAL_LOOK_MS = 15_000;

export interface MacPromptSyncDeps {
  client: () => CloudClient | null;
  dir: () => string;
  now?: () => number;
  stillMs?: number;
  /** A run of it is going on this Mac, so its files are mid-write. */
  running?: (id: string) => boolean;
  /** Until this answers yes, no cloud state is written here (alerts delivered and run chats home). */
  cloudCaughtUp?: (id: string) => Promise<boolean>;
  /** Turns off what a phone paused, before this Mac says anything about pauses itself. */
  followPauses?: () => Promise<unknown>;
  changed?: () => void;
  /** The time to sign with, past the newest the host holds (mac-sync.ts). */
  next: () => number;
  /** This Mac set the host up, and this is the copy of Sideboard that approved. */
  manages: () => boolean;
  inventory: () => InventoryDeps;
  /** Null: they cannot be read, which is not a disconnect. */
  tokens: () => ConnectionTokens | null;
  choices: () => ConnectorCloudChoices | null;
}

type Sources = { stamps: string; spec: string; files: AutomationFile[]; hashes: Array<{ path: string; sha256: string; changedMs: number }>; version: string };

/** Whether the host's copy of this approval has had a trial run that passed. */
export const trialPassed = (row: HostPromptRow): boolean =>
  row.trial?.state === 'passed' && row.trial.approvedAt === row.approvedAt && row.trial.specHash === row.specHash;

const trialOf = (row: HostPromptRow) =>
  row.trial && row.trial.approvedAt === row.approvedAt && row.trial.specHash === row.specHash ? row.trial : null;

/** The approval, when this app sealed it and this Mac's key signed it for this host. */
export function approvedSpec(client: Pick<CloudClient, 'device' | 'hostKey'>, record: PromptCloudRecord): PromptAutomationSpec | null {
  if (!record.approval || !client.hostKey || !cloudApprovalSealMatches(sealedText(record.approval.sig, record), record.seal)) return null;
  const spec = verifyPromptSpec(record.approval, { signer: client.device.publicKey, host: client.hostKey });
  return spec && spec.id === record.id ? spec : null;
}

const stateGrant = (spec: PromptAutomationSpec): StateGrant => ({
  id: spec.id,
  home: spec.home,
  sourceFiles: readOnlyPaths(spec.uses),
  stateFiles: spec.uses.state,
});

export class MacPromptSync {
  private rows = new Map<string, HostPromptRow>();
  private readonly seen = new Map<string, Map<string, { sha256: string; changedAt: number }>>();
  private readonly cache = new Map<string, Sources>();
  /** What the files newly reach, per version: working it out reads the job's history. */
  private readonly reach = new Map<string, string[]>();
  /** In memory only, as a command automation's keys. */
  private readonly sentKeys = new Map<string, string>();
  private readonly refused = new Set<string>();
  private readonly askedTrial = new Set<string>();
  /** Turned off here, and the host told so this session: that also takes over a phone's pause. */
  private readonly saidOff = new Set<string>();
  /** Unpauses with no answer yet: the cloud may be running them, so this Mac keeps claiming. */
  private readonly lifting = new Set<string>();
  private lookedAt = 0;
  /** Why the last pass could not finish one, in words for the person. */
  readonly problems = new Map<string, string>();
  /** Edits the host has not been given, because they need a new approval. */
  readonly waiting = new Map<string, string[]>();
  readonly state: MacStateFiles;

  constructor(private readonly deps: MacPromptSyncDeps) {
    this.state = new MacStateFiles({
      now: () => this.now(),
      running: deps.running,
      alertsDelivered: deps.cloudCaughtUp,
      privateDirs: () => privateDirs(deps.dir()),
      changed: () => deps.changed?.(),
      subject: {
        named: (id) => promptCloudRecord(id)?.approval?.spec.uses.state ?? [],
        claimed: (id) => Boolean(getSchedule(id)?.pendingRun),
        counts: (id) => {
          const record = promptCloudRecord(id);
          return Boolean(record?.approval && !record.removed && record.approval.spec.uses.state.length);
        },
      },
    });
    // A write-back cut off partway is put back before anything reads those files.
    for (const record of readPromptCloudRecords()) {
      try {
        restoreState(record.id);
        dropState(record.id);
      } catch (err) {
        this.problems.set(record.id, err instanceof Error ? err.message : String(err));
      }
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get still(): number {
    return this.deps.stillMs ?? STILL_MS;
  }

  private hosted(client: CloudClient): boolean {
    return client.hostLists.includes(PROMPT_AUTOMATIONS_FEATURE);
  }

  /** The rows the host listed. */
  listed(prompts: unknown): void {
    // What the host says now is how each stands.
    this.lifting.clear();
    this.rows = new Map((Array.isArray(prompts) ? (prompts as HostPromptRow[]) : []).map((row) => [row.id, row]));
  }

  /** Whether the host should be asked again: a trial run it was asked for has no result here yet. */
  wantsList(): boolean {
    const owed = [...this.rows.values()].some((row) => 'trial' in row && !trialPassed(row) && trialOf(row)?.state !== 'failed');
    if (!owed || this.now() - this.lookedAt < TRIAL_LOOK_MS) return false;
    this.lookedAt = this.now();
    return true;
  }

  hostRow(id: string): HostPromptRow | null {
    return this.rows.get(id) ?? null;
  }

  newest(): number {
    return Math.max(0, ...[...this.rows.values()].flatMap((row) => [row.approvedAt, row.setAt]));
  }

  reset(): void {
    this.sentKeys.clear();
    this.askedTrial.clear();
    this.saidOff.clear();
    this.state.reset();
  }

  hostGone(): void {
    this.reset();
    this.rows.clear();
  }

  async run(client: CloudClient): Promise<void> {
    if (!this.hosted(client)) return;
    const tasks = new Map(listSchedules().map((task) => [task.id, task]));
    for (const record of readPromptCloudRecords()) {
      // Another copy of Sideboard on this Mac wrote none of these, and leaves them.
      if (!this.deps.manages()) break;
      const before = `${this.problems.get(record.id)}|${this.waiting.get(record.id)?.join()}`;
      try {
        await this.one(client, record, tasks.get(record.id) ?? null);
        this.problems.delete(record.id);
      } catch (err) {
        this.problems.set(record.id, err instanceof Error ? err.message : String(err));
      }
      if (`${this.problems.get(record.id)}|${this.waiting.get(record.id)?.join()}` !== before) this.deps.changed?.();
    }
    await this.removeUnknown(client);
    if (this.deps.manages()) rememberPromptRows([...this.rows.values()], this.lifting);
  }

  /** Rows this Mac has no record of (the file was lost): their tokens must not stay on the host. */
  private async removeUnknown(client: CloudClient): Promise<void> {
    if (!this.deps.manages()) return;
    for (const id of [...this.rows.keys()]) {
      if (readPromptCloudRecords().some((record) => record.id === id)) continue;
      await this.send(client, id, { cmd: 'prompt-remove', id, at: this.deps.next() });
      this.forget(id);
    }
  }

  private async send(client: CloudClient, id: string, command: PromptAutomationCommand | PromptTrialCommand): Promise<void> {
    const text = JSON.stringify(command);
    const parts: string[] = [];
    for (let at = 0; at < text.length; at += MIRROR_PART_CHARS) parts.push(text.slice(at, at + MIRROR_PART_CHARS));
    const row = (await sendInParts(client, { type: 'automation-part', ok: 'automation-ok' }, parts)) as HostPromptRow | null;
    this.lifting.delete(id);
    if (row) this.rows.set(id, row);
    else this.rows.delete(id);
    this.deps.changed?.();
  }

  private forget(id: string): void {
    for (const map of [this.seen, this.cache, this.sentKeys, this.problems, this.waiting, this.saidOff, this.lifting]) map.delete(id);
    this.state.forget(id);
  }

  private keysFor(spec: PromptAutomationSpec, tokens: ConnectionTokens): Record<string, string> {
    return Object.fromEntries(connectionsOf(spec.uses).flatMap((service) => (tokens[service] ? [[CLOUD_KEY_FOR[service], tokens[service]!]] : [])));
  }

  /** Why its tokens cannot go or stay, or null. */
  private tokens(spec: PromptAutomationSpec): { keys: Record<string, string>; problem: string | null; unreadable: boolean } {
    const tokens = this.deps.tokens();
    const choices = this.deps.choices();
    const services = connectionsOf(spec.uses);
    if (services.length && (!tokens || !choices)) return { keys: {}, problem: null, unreadable: true };
    const problem = services.map((s) => tokenProblem(s, tokens, choices)).find(Boolean) ?? null;
    return { keys: problem ? {} : this.keysFor(spec, tokens ?? {}), problem, unreadable: false };
  }

  /** Off here, not approved here, its token taken back, or not yet shown to work. */
  private toPause(held: HostPromptRow, task: ScheduledTask, spec: PromptAutomationSpec | null, tokenGone: boolean): boolean {
    return !task.enabled || !spec || tokenGone || !trialPassed(held);
  }

  private sources(id: string, spec: PromptAutomationSpec): Sources {
    const stamps = readOnlyPaths(spec.uses).map((path) => namedFileStamp(path) ?? '').join('|');
    const hash = promptSpecHash(spec);
    const cached = this.cache.get(id);
    if (cached && cached.spec === hash && cached.stamps === stamps) return cached;
    const read = readRunFiles(spec.uses, 'source', spec.home, privateDirs(this.deps.dir()));
    const files = asUpload(read);
    const hashes = read.map((f, i) => ({ path: f.path, sha256: hashOfFile(files[i]!), changedMs: f.changedMs }));
    const next = { spec: hash, stamps, files, hashes, version: promptVersionOf(spec, files) };
    this.cache.set(id, next);
    return next;
  }

  /** Unchanged for 10 seconds, as `MacAutomationSync.isStill` judges it. */
  private isStill(id: string, now: Sources): boolean {
    const last = this.seen.get(id);
    const clock = this.now();
    let still = true;
    const next = new Map(
      now.hashes.map(({ path, sha256, changedMs }): [string, { sha256: string; changedAt: number }] => {
        const was = last?.get(path);
        const dated = changedMs <= clock;
        const changedAt = Math.min(clock, was && was.sha256 !== sha256 ? clock : (was?.changedAt ?? (dated ? 0 : clock)));
        if (clock - Math.max(changedAt, dated ? changedMs : 0) < this.still) still = false;
        return [path, { sha256, changedAt }];
      }),
    );
    this.seen.set(id, next);
    return still;
  }

  /** What the files reach now that the person did not approve, in words. */
  private async newReach(record: PromptCloudRecord, version: string, task: ScheduledTask): Promise<string[]> {
    if (!record.seen?.analyzed) return ['What it uses'];
    const key = `${record.approval!.sig} ${version} ${task.updatedAt}`;
    let found = this.reach.get(key);
    if (!found) this.reach.set(key, (found = await inventoryChanges(record.id, { seen: record.seen }, this.deps.inventory(), record.answers)));
    return found;
  }

  /** A key in an edited file is refused here, as when it was approved. */
  private checkSecrets(files: readonly AutomationFile[]): void {
    const known = [...this.deps.inventory().knownKeys(), ...Object.values(this.deps.tokens() ?? {})];
    for (const file of files) {
      const found = secretContentProblem(Buffer.from(file.bytes, 'base64url'), known, file.path);
      if (found) throw new Error(`Not sent: ${file.path} holds ${found}`);
    }
  }

  private async one(client: CloudClient, record: PromptCloudRecord, task: ScheduledTask | null): Promise<void> {
    const { id } = record;
    const known = this.rows.get(id) ?? null;
    // Deleted only where the whole file says so: one that cannot be read lists nothing.
    if (record.removed || (!task && !listSchedulesStrict().some((t) => t.id === id))) {
      // Sent even when the host holds nothing: an approval from before it is then refused.
      await this.send(client, id, { cmd: 'prompt-remove', id, at: Math.max(this.deps.next(), record.signedAt + 1) });
      dropPromptCloudRecord(id);
      this.forget(id);
      return;
    }
    if (!task) return;
    const spec = approvedSpec(client, record);
    const token = spec ? this.tokens(spec) : { keys: {}, problem: null, unreadable: false };
    // With the connections unreadable a pause may be said, never lifted: one may be why it is paused.
    if (known) await this.sayPaused(client, record, known, task, spec, Boolean(token.problem), !token.unreadable);
    if (!spec) throw new Error('Approve it again');
    if (token.unreadable) throw new Error('Your connections can’t be read, so nothing is copied');
    if (token.problem) throw new Error(`${token.problem}. Or switch this off to delete your cloud’s copy of the token.`);

    const approval = record.approval!;
    let now: Sources;
    try {
      now = this.sources(id, spec);
    } catch (err) {
      if (known && known.macVersion !== UNREADABLE_VERSION) await this.send(client, id, { cmd: 'prompt-seen', id, version: UNREADABLE_VERSION });
      throw err;
    }
    const still = this.isStill(id, now);
    const sign = () => signSet(client.device, { id, version: now.version, host: client.hostKey!, at: this.deps.next() });
    const upload = async (command: PromptAutomationCommand) => {
      try {
        await this.send(client, id, command);
      } catch (err) {
        const why = err instanceof Error ? err.message : '';
        if (why.includes(STALE_APPROVAL)) this.refused.add(approval.sig);
        if (why.includes(NEWER_SET)) this.refused.add(`${approval.sig} ${now.version}`);
        throw err;
      }
    };
    if (this.refused.has(approval.sig)) throw new Error(`Approve it again: ${STALE_APPROVAL}`);
    if (this.refused.has(`${approval.sig} ${now.version}`)) throw new Error(NEWER_SET);

    if (!known || known.specHash !== promptSpecHash(spec) || known.approvedAt !== approval.at) {
      if (!still || this.deps.running?.(id)) return;
      const changes = await this.newReach(record, now.version, task);
      this.waiting.set(id, changes);
      if (changes.length) return;
      const state = uploadRunFiles(spec.uses, 'state', spec.home, privateDirs(this.deps.dir()));
      this.checkSecrets([...now.files, ...state]);
      await this.deps.followPauses?.();
      if (!this.stillWanted(record, spec)) return;
      // Paused until its trial run passes.
      await upload({ cmd: 'prompt-put', approval, set: sign(), files: [...now.files, ...state], keys: token.keys, paused: true });
      this.sentKeys.set(id, JSON.stringify(token.keys));
    } else {
      // A change that waits for the person is one the cloud is behind on too.
      const unapproved = promptSpecChanges(spec, task, this.deps.inventory().chat).length > 0;
      const seen = unapproved ? UNAPPROVED_VERSION : now.version;
      if (known.macVersion !== seen) await this.send(client, id, { cmd: 'prompt-seen', id, version: seen });
      if (known.version === now.version) this.waiting.delete(id);
      else if (still) {
        const changes = await this.newReach(record, now.version, task);
        this.waiting.set(id, changes);
        if (!changes.length && this.stillWanted(record, spec)) {
          this.checkSecrets(now.files);
          await upload({ cmd: 'prompt-version', id, set: sign(), files: now.files });
        }
      }
      const keys = JSON.stringify(token.keys);
      if (Object.keys(token.keys).length && this.sentKeys.get(id) !== keys && this.stillWanted(record, spec)) {
        await this.send(client, id, { cmd: 'prompt-keys', id, keys: token.keys });
        this.sentKeys.set(id, keys);
      }
    }
    if (!this.stillWanted(record, spec)) return;
    await this.trial(client, task, this.rows.get(id) ?? null);
    const held = this.rows.get(id);
    if (held) await this.sayPaused(client, record, held, task, spec, false);
    await this.syncState(client, spec);
  }

  /** Asked right before something is sent: the person may have switched it off, or its token back, during the pass. */
  private stillWanted(record: PromptCloudRecord, spec: PromptAutomationSpec): boolean {
    const now = promptCloudRecord(record.id);
    if (!now || now.removed || now.approval?.sig !== record.approval?.sig) return false;
    const tokens = this.tokens(spec);
    return !tokens.problem && !tokens.unreadable;
  }

  /**
   * Written down before the cloud may run it: from here this Mac claims each
   * firing, also where the answer to the unpause is lost.
   */
  private claimFirst(id: string, spec: PromptAutomationSpec): void {
    const record = promptCloudRecord(id);
    if (!record) return;
    putPromptCloudRecord({ ...record, hostSpec: spec });
    this.lifting.add(id);
  }

  private async sayPaused(
    client: CloudClient,
    record: PromptCloudRecord,
    held: HostPromptRow,
    task: ScheduledTask,
    spec: PromptAutomationSpec | null,
    tokenGone: boolean,
    mayLift = true,
  ): Promise<void> {
    if (task.enabled) this.saidOff.delete(held.id);
    const unsaid = !task.enabled && !this.saidOff.has(held.id);
    if (this.toPause(held, task, spec, tokenGone) === held.paused && !unsaid) return;
    await this.deps.followPauses?.();
    // Read again: a phone's pause may just have turned it off.
    const now = getSchedule(held.id) ?? task;
    const paused = this.toPause(held, now, spec, tokenGone);
    // A phone's pause of a row already paused stays on the host until the Mac says its own.
    const takeOver = !now.enabled && !this.saidOff.has(held.id);
    if (paused === held.paused && !takeOver) return;
    if (!paused) {
      // Only the approval these checks are of: a row of an earlier one keeps its permissions, and waits for the new upload.
      if (!mayLift || !spec || held.approvedAt !== record.approval?.at || held.specHash !== promptSpecHash(spec)) return;
      // Asked again here: it may have been switched off, or its token taken back, while the phone was asked.
      if (!this.stillWanted(record, spec)) return;
      this.claimFirst(held.id, spec);
    }
    await this.send(client, held.id, { cmd: 'prompt-pause', id: held.id, paused });
    if (!now.enabled) this.saidOff.add(held.id);
  }

  /** Asks for the trial run of the approval the host holds, once, where it can make one. */
  private async trial(client: CloudClient, task: ScheduledTask, held: HostPromptRow | null): Promise<void> {
    if (!held || !('trial' in held) || trialOf(held) || !task.enabled) return;
    const key = `${held.id} ${held.approvedAt}`;
    if (this.askedTrial.has(key)) return;
    await this.send(client, held.id, { cmd: 'prompt-trial', id: held.id, specHash: held.specHash, approvedAt: held.approvedAt });
    this.askedTrial.add(key);
  }

  private async syncState(client: CloudClient, spec: PromptAutomationSpec, turn: StateTurn = {}): Promise<void> {
    if (!spec.uses.state.length) return;
    const { id } = spec;
    const link: StateLink = {
      send: (command: AutomationCommand) => {
        // A run here may have written a key into its own state.
        if (command.cmd === 'state') this.checkSecrets(command.files);
        return this.send(client, id, promptStateCommand(command));
      },
      fetch: () => fetchCloudState(client, id),
    };
    const grant = stateGrant(spec);
    await this.state.send(grant, link, turn);
    const held = this.rows.get(id)?.cloudState ?? undefined;
    if (turn.claimed) await this.state.takeBack(grant, link, turn);
    else if (held !== undefined && held !== null) await this.state.takeBack(grant, link, { held });
  }

  /** Before this Mac runs it: what the cloud saw is written here first. */
  async beforeRun(id: string, signal: AbortSignal): Promise<void> {
    const client = this.deps.client();
    const record = promptCloudRecord(id);
    if (!client?.hostKey || !this.hosted(client) || !this.deps.manages() || !record || record.removed) return;
    const spec = approvedSpec(client, record);
    if (spec) await this.syncState(client, spec, { claimed: true, signal });
  }

  /** Whether a quit has something to tell the host first. */
  owes(): boolean {
    const client = this.deps.client();
    if (!client?.role || client.hold || !this.hosted(client) || !this.deps.manages()) return false;
    return readPromptCloudRecords().some((record) => {
      const held = this.rows.get(record.id);
      const task = getSchedule(record.id);
      if (record.removed || !task) return true;
      if (!held) return false;
      return (!task.enabled && !held.paused) || this.state.unsent(record.id);
    });
  }
}

/** The state messages of a command automation, as a prompt automation's. */
function promptStateCommand(command: AutomationCommand): PromptAutomationCommand {
  if (command.cmd === 'state') return { cmd: 'prompt-state', id: command.id, files: command.files, ago: command.ago };
  if (command.cmd === 'took') return { cmd: 'prompt-took', id: command.id, seq: command.seq };
  throw new Error(`not a state command: ${command.cmd}`);
}
