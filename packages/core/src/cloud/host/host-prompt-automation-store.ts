/**
 * The cloud host's copy of the approved prompt automations
 * (docs/system/cloud-automations-prompts.md): the signed approval, the two
 * pauses and the upload commands, encrypted beside the command automations and
 * gone with Lock. Its files, state and keys are in
 * host-prompt-automation-files.ts. Only the owner Mac writes. Anything it did
 * not sign for this host is not ready, and nothing is written for a command
 * that is refused.
 *
 * `prompt-automation-floor.json` holds how new the newest approval and set of
 * files were, per automation. It outlives a remove and Lock, so an older one
 * never comes back.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimedPrompt, parsePromptCommand, promptSpecHash, verifyPromptSpec } from '../automation/prompt-spec.js';
import type { HostPromptRecord, HostPromptRow, PromptAutomationCommand, PromptAutomationSpec, PromptTrial, PromptTrialCommand } from '../automation/prompt-types.js';
import { connectionsOf, isSealedRun } from '../automation/run-uses.js';
import { runKeysProblem } from '../automation/run-uses-spec.js';
import { CLOUD_KEY_FOR } from '../automation/grant.js';
import type { ClaimedAutomation } from '../automation/types.js';
import { STALE_APPROVAL, UNAPPROVED_VERSION, UNREADABLE_VERSION, type CloudStateSet } from '../automation/upload-wire.js';
import { RESPONSE_CHAT_PREFIX } from '../workspace/prompt-run-wire.js';
import { CLOUD_HARNESSES, cloudHarnessRefusal, SEALABLE_HARNESSES } from '../harnesses.js';
import { writeAtomic } from './audit-files.js';
import type { CloudHost } from './cloud-host.js';
import { AUTOMATIONS_MAX, AutomationRefusal, automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';
import { HostPromptFiles, type SentFiles } from './host-prompt-automation-files.js';
import { poolOf } from './host-takeover.js';

const FOLDER = 'p';

type Floor = { at: number; removed: boolean; setAt?: number };
/** `macVersion`: the version of the files the Mac last said it has. */
type Stored = HostPromptRecord & { macVersion?: string; phoneSeen?: true };

/** An approved prompt automation as the alerts watch it. `behind`: the Mac has newer than what runs here. */
export type WatchedPrompt = { spec: PromptAutomationSpec; paused: boolean; phonePaused: boolean; behind: boolean };

/**
 * What a firing needs to be followed after a restart. `workspaceId`: where it was
 * sent, or was being sent; `sentAs`: under which approval; `files`: what it was
 * sent, where it was sent any.
 */
export type PromptRunNote = { run: string; deadline: number; workspaceId: string | null; sentAs?: string; files?: SentFiles };

/** The newest trial run of one automation. `run`, `workspaceId`: the one going, or that went. */
export type TrialRecord = { trial: PromptTrial; run?: string; workspaceId?: string; starts: number };

/**
 * What a run of this spec needs that the host cannot give it, so it never runs
 * with less than was approved: a part not built yet, or an agent whose web
 * tools cannot be turned off for a sealed run.
 */
function notCarried({ uses, agent }: PromptAutomationSpec): string[] {
  return [
    ...(isSealedRun(uses) && !SEALABLE_HARNESSES.has(agent) ? [`${CLOUD_HARNESSES[agent].label} cannot be kept off the web, so it cannot run this one`] : []),
  ];
}

type Held = { record: Stored; spec: PromptAutomationSpec | null };

export class HostPromptStore {
  /** Its files, state and keys. */
  readonly files: HostPromptFiles;

  constructor(private readonly host: CloudHost) {
    this.files = new HostPromptFiles(host);
  }

  private noteName(id: string): string {
    return `${FOLDER}/${hashName(id)}`;
  }

  private runName(id: string): string {
    return `pr/${hashName(id)}`;
  }

  runNote(id: string): PromptRunNote | null {
    return this.host.locked ? null : automationStore(this.host).note<PromptRunNote>(this.runName(id));
  }

  setRunNote(id: string, note: PromptRunNote): void {
    automationStore(this.host).setNote(this.runName(id), note);
  }

  clearRunNote(id: string): void {
    if (!this.host.locked && !this.host.store.stopped) automationStore(this.host).setNote(this.runName(id), null);
  }

  trialRecord(id: string): TrialRecord | null {
    return this.host.locked ? null : automationStore(this.host).note<TrialRecord>(this.trialName(id));
  }

  setTrialRecord(id: string, record: TrialRecord | null): void {
    if (!this.host.locked && !this.host.store.stopped) automationStore(this.host).setNote(this.trialName(id), record);
  }

  private trialName(id: string): string {
    return `ptr/${hashName(id)}`;
  }

  /** The automations with a trial run owed or going. */
  owedTrials(): string[] {
    return this.all().flatMap(({ record }) => (this.trialRecord(record.approval.spec.id)?.trial.state === 'running' ? [record.approval.spec.id] : []));
  }

  /**
   * The approval, where a trial run of it can be made: as `ready`, but paused by
   * the Mac or not, as it is until one passes. A phone's stop still holds.
   */
  trialReady(id: string): { spec: PromptAutomationSpec; approvedAt: number } | null {
    const held = this.at(id);
    if (!held?.spec || held.record.phonePaused || this.rowOf(held).missing.length > 0) return null;
    return { spec: held.spec, approvedAt: held.record.approval.at };
  }

  /** The approval a run going now is under. `trial`: it is a trial run. */
  runnable(id: string, trial: boolean): PromptAutomationSpec | null {
    return trial ? (this.trialReady(id)?.spec ?? null) : this.ready(id);
  }

  /** Turned off, from the Mac or a phone. */
  paused(id: string): boolean {
    const record = this.at(id)?.record;
    return Boolean(record?.paused || record?.phonePaused);
  }

  // A locked host reads nothing: asking for the key would make a new one.
  private all(): Held[] {
    if (this.host.locked) return [];
    const notes = automationStore(this.host);
    return notes.noteNames(FOLDER).flatMap((name) => {
      const record = notes.note<Stored>(name);
      return record ? [this.held(record)] : [];
    });
  }

  private held(record: Stored): Held {
    const owner = { signer: this.host.state.owner ?? '', host: this.host.identity.publicKey };
    return { record, spec: verifyPromptSpec(record.approval, owner) };
  }

  /** A command grant held under this id: the schedule is a command automation now (the Mac removes one it no longer is). */
  private superseded(id: string): boolean {
    return automationStore(this.host).grant(id) !== null;
  }

  private at(id: string): Held | null {
    if (this.host.locked) return null;
    const record = automationStore(this.host).note<Stored>(this.noteName(id));
    return record ? this.held(record) : null;
  }

  /** Why this host cannot make a cloud run of this spec, whatever it holds, in words for the person. */
  private cannot(spec: PromptAutomationSpec): string[] {
    const attached = poolOf(this.host);
    if (!attached) return ['your cloud host runs no cloud workspaces'];
    const harness = cloudHarnessRefusal(spec.agent, attached.pool.opts.enabledHarnesses);
    return [
      ...(this.superseded(spec.id) ? ['it is a command automation now'] : []),
      ...(harness ? [harness] : []),
      ...(spec.chatId === null ? [] : ['continuing one chat does not work in your cloud yet']),
      ...(spec.when.kind === 'ticket-assigned' ? ['starting from an assigned ticket does not work in your cloud yet'] : []),
      ...notCarried(spec),
    ];
  }

  private rowOf({ record, spec }: Held): HostPromptRow {
    const { id } = record.approval.spec;
    const missing = spec ? [...this.cannot(spec), ...this.files.incomplete(spec)] : ['approval by this Mac'];
    const paused = record.paused === true;
    const state = this.files.state(id);
    return {
      id,
      specHash: promptSpecHash(record.approval.spec),
      approvedAt: record.approval.at,
      paused,
      ready: !paused && !record.phonePaused && missing.length === 0,
      missing,
      setAt: this.floor(id)?.setAt ?? 0,
      version: this.files.set(id)?.version ?? null,
      macVersion: record.macVersion ?? null,
      cloudState: state?.from === 'cloud' ? state.seq : null,
      trial: this.trialRecord(id)?.trial ?? null,
    };
  }

  rows(): HostPromptRow[] {
    return this.all().map((held) => this.rowOf(held));
  }

  /** The ones this host can run, paused and incomplete ones included: what the alerts watch and the devices are told of. */
  watched(): WatchedPrompt[] {
    return this.all().flatMap(({ record, spec }) =>
      spec && this.cannot(spec).length === 0 ? [{ spec, paused: record.paused === true, phonePaused: record.phonePaused === true, behind: this.behind(spec.id, record) }] : [],
    );
  }

  private behind(id: string, { macVersion }: Stored): boolean {
    const held = this.files.set(id)?.version;
    return macVersion !== undefined && held !== undefined && macVersion !== held;
  }

  /** The chat the automation's posts go to, made by the first one. */
  responseChat(id: string): string {
    const held = automationStore(this.host).note<{ chatId: string }>(this.chatName(id));
    return held?.chatId ?? `${RESPONSE_CHAT_PREFIX}${hashName(id).slice(0, 32)}`;
  }

  /** Another in its place, when that one was archived. */
  newResponseChat(id: string, run: string): string {
    const chatId = `${RESPONSE_CHAT_PREFIX}${hashName(`${id} ${run}`).slice(0, 32)}`;
    automationStore(this.host).setNote(this.chatName(id), { chatId });
    return chatId;
  }

  private chatName(id: string): string {
    return `pc/${hashName(id)}`;
  }

  /** The ones ready to run here, for the claims. */
  list(): ClaimedAutomation[] {
    return this.watched().flatMap((w) => (w.paused || w.phonePaused || this.files.incomplete(w.spec).length ? [] : [claimedPrompt(w.spec)]));
  }

  holds(id: string): boolean {
    return this.at(id) !== null && !this.superseded(id);
  }

  /** The approval held, whether or not it can run now. */
  spec(id: string): PromptAutomationSpec | null {
    return this.at(id)?.spec ?? null;
  }

  /** The approval, where it may run now; null otherwise. */
  ready(id: string): PromptAutomationSpec | null {
    const held = this.at(id);
    return held?.spec && this.rowOf(held).ready ? held.spec : null;
  }

  /** A phone's Pause. False when the host does not hold the automation. */
  pauseFromPhone(id: string): boolean {
    const held = this.at(id);
    if (!held) return false;
    const { phoneSeen: _phoneSeen, ...record } = held.record;
    this.save(id, { ...record, phonePaused: true });
    return true;
  }

  /**
   * The owner Mac was told of these pauses. Only one it has been told of can its
   * own pause take over: one made after it looked stays.
   */
  phonePausesSeen(ids: readonly string[]): void {
    for (const id of ids) {
      const record = this.at(id)?.record;
      if (record?.phonePaused && !record.phoneSeen) this.save(id, { ...record, phoneSeen: true });
    }
  }

  /** The newest time taken for any approval, set or remove. The Mac signs past it. */
  newest(): number {
    return Math.max(0, ...Object.values(this.floors()).flatMap((floor) => [floor.at, floor.setAt ?? 0]));
  }

  /** The state set the owner Mac reads back, or null. */
  stateSet(id: string): CloudStateSet | null {
    return this.at(id) ? this.files.stateSet(id) : null;
  }

  /**
   * A connection's token, for putting into a run's request on this host. Null
   * unless the host serves, the approval names it and the automation may run
   * now: not paused (a `trial` run may be), complete, and not since taken over
   * by a command automation.
   */
  keyValue(id: string, name: string, trial = false): string | null {
    if (this.host.hostState !== 'serving') return null;
    const spec = this.runnable(id, trial);
    if (!spec || !connectionsOf(spec.uses).some((service) => CLOUD_KEY_FOR[service] === name)) return null;
    return this.files.key(id, name);
  }

  /** One command from the owner Mac; the automation's row after it, or null when it is gone. */
  apply(raw: unknown): HostPromptRow | null {
    const command = parsePromptCommand(raw);
    if (!command) throw new AutomationRefusal('unknown automation command');
    if (command.cmd === 'prompt-put') return this.put(command);
    const { id } = command;
    const held = this.at(id);
    if (command.cmd === 'prompt-remove') {
      const floor = this.floor(id);
      this.setFloor(id, { ...floor, at: Math.max(floor?.at ?? 0, command.at), removed: true });
      automationStore(this.host).setNote(this.noteName(id), null);
      automationStore(this.host).setNote(this.chatName(id), null);
      this.setTrialRecord(id, null);
      this.files.remove(id);
      this.host.audit('automation-removed', { id });
      return null;
    }
    if (!held) throw new AutomationRefusal('your cloud host does not hold this automation');
    if (command.cmd === 'prompt-pause') {
      // The Mac turning it off takes over a phone's pause it has seen, so turning it on again there resumes it.
      const { phonePaused, phoneSeen, ...rest } = held.record;
      const stays = phonePaused && !(command.paused && phoneSeen);
      this.save(id, { ...rest, paused: command.paused, ...(stays ? { phonePaused, ...(phoneSeen ? { phoneSeen } : {}) } : {}) });
      return this.row(id);
    }
    if (!held.spec) throw new AutomationRefusal('this approval is not the owner Mac’s: approve it again');
    if (command.cmd === 'prompt-trial') return this.oweTrial(command, held.record);
    this.change(command, held.record, held.spec);
    return this.row(id);
  }

  /** What changes under the approval held. A change to the approval itself only comes as `prompt-put`. */
  private change(command: Exclude<PromptAutomationCommand, { cmd: 'prompt-put' | 'prompt-pause' | 'prompt-remove' | 'prompt-trial' }>, record: Stored, spec: PromptAutomationSpec): void {
    const { id } = command;
    if (command.cmd === 'prompt-seen') {
      if (command.version !== UNREADABLE_VERSION && command.version !== UNAPPROVED_VERSION && !/^[A-Za-z0-9_-]{43}$/.test(command.version)) throw new AutomationRefusal('not a version');
      this.save(id, { ...record, macVersion: command.version });
    } else if (command.cmd === 'prompt-state') {
      this.files.putMacState(spec.uses, id, command.files, command.ago);
    } else if (command.cmd === 'prompt-took') {
      this.files.took(id, command.seq);
    } else if (command.cmd === 'prompt-keys') {
      const problem = runKeysProblem(spec.uses, command.keys);
      if (problem) throw new AutomationRefusal(problem);
      this.files.putKeys(id, this.files.keysFor(spec.uses, id, command.keys));
    } else {
      // Signed over the held spec: a set made for a changed one is refused, and the approved one goes on.
      const floor = this.floor(id) ?? { at: record.approval.at, removed: false };
      const { record: set, at } = this.files.checkSet(command.set, spec, this.files.checkSources(spec.uses, command.files), floor.setAt ?? 0);
      this.setFloor(id, { ...floor, setAt: at });
      this.files.putSet(id, set);
      this.save(id, { ...record, macVersion: set.version });
      this.host.audit('automation-version', { id });
    }
  }

  /** One trial run for one approval: asked again, the answer is the one there is. */
  private oweTrial({ id, specHash, approvedAt }: PromptTrialCommand, record: Stored): HostPromptRow | null {
    if (specHash !== promptSpecHash(record.approval.spec) || approvedAt !== record.approval.at) {
      throw new AutomationRefusal('that is not the approval your cloud holds');
    }
    const made = this.trialRecord(id)?.trial;
    if (made?.specHash !== specHash || made.approvedAt !== approvedAt) {
      this.setTrialRecord(id, { trial: { specHash, approvedAt, state: 'running', at: this.host.now(), found: 'not-exercised', why: null }, starts: 0 });
    }
    return this.row(id);
  }

  private put({ approval, set, files, keys, paused }: Extract<PromptAutomationCommand, { cmd: 'prompt-put' }>): HostPromptRow | null {
    const owner = { signer: this.host.state.owner ?? '', host: this.host.identity.publicKey };
    const spec = verifyPromptSpec(approval, owner);
    if (!spec) throw new AutomationRefusal('this approval is not signed by the owner Mac');
    const before = this.at(spec.id);
    if (!before && automationStore(this.host).noteNames(FOLDER).length >= AUTOMATIONS_MAX) {
      throw new AutomationRefusal(`your cloud host holds at most ${AUTOMATIONS_MAX} prompt automations`);
    }
    const floor = this.floor(spec.id);
    if (floor && (approval.at < floor.at || (approval.at === floor.at && floor.removed))) throw new AutomationRefusal(STALE_APPROVAL);
    const checked = this.files.checkFiles(spec.uses, files);
    const { record: made, at: setAt } = this.files.checkSet(set, spec, checked, floor?.setAt ?? 0);
    const held = this.files.keysFor(spec.uses, spec.id, keys);
    if (connectionsOf(spec.uses).some((service) => !held[CLOUD_KEY_FOR[service]])) throw new AutomationRefusal('a key has no value');
    // First, so a stop partway never leaves an older approval or set acceptable.
    this.setFloor(spec.id, { at: approval.at, removed: false, setAt });
    // A new approval ends the trial of the one before: its result says nothing of this one.
    const tried = this.trialRecord(spec.id)?.trial;
    if (tried && (tried.approvedAt !== approval.at || tried.specHash !== promptSpecHash(spec))) this.setTrialRecord(spec.id, null);
    this.files.putKeys(spec.id, held);
    this.files.putApprovedState(spec.id, before?.record.approval.spec.uses.state ?? null, spec, checked);
    this.files.putSet(spec.id, made);
    // A new approval does not undo a phone's pause.
    const { phonePaused, phoneSeen } = before?.record ?? {};
    // Written last: until here the old approval does not match the new set, so nothing runs half of each.
    this.save(spec.id, { approval: { ...approval, spec }, paused, macVersion: made.version, ...(phonePaused ? { phonePaused, ...(phoneSeen ? { phoneSeen } : {}) } : {}) });
    this.host.audit('automation-approved', { id: spec.id });
    return this.row(spec.id);
  }

  private row(id: string): HostPromptRow | null {
    const held = this.at(id);
    return held ? this.rowOf(held) : null;
  }

  private save(id: string, record: Stored): void {
    automationStore(this.host).setNote(this.noteName(id), record);
  }

  private floorPath(): string {
    return join(this.host.store.dir, 'prompt-automation-floor.json');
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
}

const stores = new WeakMap<CloudHost, HostPromptStore>();

export function promptStore(host: CloudHost): HostPromptStore {
  let store = stores.get(host);
  if (!store) stores.set(host, (store = new HostPromptStore(host)));
  return store;
}
