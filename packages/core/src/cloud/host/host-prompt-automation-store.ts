/**
 * The cloud host's copy of the approved prompt automations
 * (docs/system/cloud-automations-prompts.md): the signed approval and the two
 * pauses, encrypted beside the command automations and gone with Lock. Only the
 * owner Mac writes. Anything it did not sign for this host is not ready.
 *
 * `prompt-automation-floor.json` holds how new the newest approval was, per
 * automation. It outlives a remove and Lock, so an older one never comes back.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimedPrompt, parsePromptCommand, promptSpecHash, verifyPromptSpec } from '../automation/prompt-spec.js';
import type { HostPromptRecord, HostPromptRow, PromptAutomationSpec } from '../automation/prompt-types.js';
import { isSealedRun, readsData, type RunUses } from '../automation/run-uses.js';
import type { ClaimedAutomation } from '../automation/types.js';
import { STALE_APPROVAL } from '../automation/upload-wire.js';
import { cloudHarnessRefusal } from '../harnesses.js';
import { writeAtomic } from './audit-files.js';
import type { CloudHost } from './cloud-host.js';
import { AUTOMATIONS_MAX, AutomationRefusal, automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';
import { poolOf } from './host-takeover.js';

const FOLDER = 'p';

type Floor = { at: number; removed: boolean };

/** An approved prompt automation as the alerts watch it. */
export type WatchedPrompt = { spec: PromptAutomationSpec; paused: boolean; phonePaused: boolean };

/**
 * What a firing needs to be followed after a restart. `workspaceId`: where it was
 * sent, or was being sent; `sentAs`: under which approval.
 */
export type PromptRunNote = { run: string; deadline: number; workspaceId: string | null; sentAs?: string };

/**
 * What a run of this spec needs that the host cannot give it yet, so it never
 * runs with less than was approved. Each line goes as its part is built.
 */
function notCarried(uses: RunUses): string[] {
  const files = uses.source.length + uses.instructions.length + uses.state.length > 0;
  const limited = readsData(uses) || isSealedRun(uses) || uses.command !== null || uses.postsTo !== null;
  return [
    ...(files || uses.folder !== null ? ['its files cannot go to your cloud yet'] : []),
    ...(limited ? ['its keys and limits do not work in your cloud yet'] : []),
  ];
}

type Held = { record: HostPromptRecord; spec: PromptAutomationSpec | null };

export class HostPromptStore {
  constructor(private readonly host: CloudHost) {}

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
      const record = notes.note<HostPromptRecord>(name);
      return record ? [this.held(record)] : [];
    });
  }

  private held(record: HostPromptRecord): Held {
    const owner = { signer: this.host.state.owner ?? '', host: this.host.identity.publicKey };
    return { record, spec: verifyPromptSpec(record.approval, owner) };
  }

  /** A command grant held under this id: the schedule is a command automation now (the Mac removes one it no longer is). */
  private superseded(id: string): boolean {
    return automationStore(this.host).grant(id) !== null;
  }

  private at(id: string): Held | null {
    if (this.host.locked) return null;
    const record = automationStore(this.host).note<HostPromptRecord>(this.noteName(id));
    return record ? this.held(record) : null;
  }

  /** Why a cloud run of this spec cannot be made here, in words for the person. */
  private missing(spec: PromptAutomationSpec): string[] {
    const attached = poolOf(this.host);
    if (!attached) return ['your cloud host runs no cloud workspaces'];
    const harness = cloudHarnessRefusal(spec.agent, attached.pool.opts.enabledHarnesses);
    return [
      ...(this.superseded(spec.id) ? ['it is a command automation now'] : []),
      ...(harness ? [harness] : []),
      ...(spec.chatId === null ? [] : ['continuing one chat does not work in your cloud yet']),
      ...(spec.when.kind === 'ticket-assigned' ? ['starting from an assigned ticket does not work in your cloud yet'] : []),
      ...notCarried(spec.uses),
    ];
  }

  private rowOf({ record, spec }: Held): HostPromptRow {
    const missing = spec ? this.missing(spec) : ['approval by this Mac'];
    const paused = record.paused === true;
    return {
      id: record.approval.spec.id,
      specHash: promptSpecHash(record.approval.spec),
      approvedAt: record.approval.at,
      paused,
      ready: !paused && !record.phonePaused && missing.length === 0,
      missing,
      // No files are kept here yet.
      setAt: 0,
      version: null,
      macVersion: null,
    };
  }

  rows(): HostPromptRow[] {
    return this.all().map((held) => this.rowOf(held));
  }

  /** The ones that can run here, paused ones included: what the alerts watch and the devices are told of. */
  watched(): WatchedPrompt[] {
    return this.all().flatMap(({ record, spec }) =>
      spec && this.missing(spec).length === 0 ? [{ spec, paused: record.paused === true, phonePaused: record.phonePaused === true }] : [],
    );
  }

  /** The ones ready to run here, for the claims. */
  list(): ClaimedAutomation[] {
    return this.watched().flatMap((w) => (w.paused || w.phonePaused ? [] : [claimedPrompt(w.spec)]));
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
    this.save(id, { ...held.record, phonePaused: true });
    return true;
  }

  /** The newest time taken for any approval or remove. The Mac signs past it. */
  newest(): number {
    return Math.max(0, ...Object.values(this.floors()).map((floor) => floor.at));
  }

  /** One command from the owner Mac; the automation's row after it, or null when it is gone. */
  apply(raw: unknown): HostPromptRow | null {
    const command = parsePromptCommand(raw);
    if (!command) throw new AutomationRefusal('unknown automation command');
    if (command.cmd === 'prompt-put') return this.put(command.approval, command.paused);
    // Nothing keeps a run's files, keys or state yet.
    if (command.cmd !== 'prompt-pause' && command.cmd !== 'prompt-remove') {
      throw new AutomationRefusal('your cloud host cannot keep an automation’s files or keys yet');
    }
    const held = this.at(command.id);
    if (command.cmd === 'prompt-remove') {
      const floor = this.floor(command.id);
      this.setFloor(command.id, { at: Math.max(floor?.at ?? 0, command.at), removed: true });
      automationStore(this.host).setNote(this.noteName(command.id), null);
      this.host.audit('automation-removed', { id: command.id });
      return null;
    }
    if (!held) throw new AutomationRefusal('your cloud host does not hold this automation');
    // The Mac turning it off takes over a phone's pause, so turning it on again there resumes it.
    const { phonePaused, ...rest } = held.record;
    this.save(command.id, { ...rest, paused: command.paused, ...(phonePaused && !command.paused ? { phonePaused } : {}) });
    return this.row(command.id);
  }

  private put(approval: HostPromptRecord['approval'], paused: boolean): HostPromptRow | null {
    const owner = { signer: this.host.state.owner ?? '', host: this.host.identity.publicKey };
    const spec = verifyPromptSpec(approval, owner);
    if (!spec) throw new AutomationRefusal('this approval is not signed by the owner Mac');
    const before = this.at(spec.id);
    if (!before && automationStore(this.host).noteNames(FOLDER).length >= AUTOMATIONS_MAX) {
      throw new AutomationRefusal(`your cloud host holds at most ${AUTOMATIONS_MAX} prompt automations`);
    }
    const floor = this.floor(spec.id);
    if (floor && (approval.at < floor.at || (approval.at === floor.at && floor.removed))) throw new AutomationRefusal(STALE_APPROVAL);
    // First, so a stop partway never leaves an older approval acceptable.
    this.setFloor(spec.id, { at: approval.at, removed: false });
    // A new approval does not undo a phone's pause.
    const phonePaused = before?.record.phonePaused;
    this.save(spec.id, { approval: { ...approval, spec }, paused, ...(phonePaused && !paused ? { phonePaused } : {}) });
    this.host.audit('automation-approved', { id: spec.id });
    return this.row(spec.id);
  }

  private row(id: string): HostPromptRow | null {
    const held = this.at(id);
    return held ? this.rowOf(held) : null;
  }

  private save(id: string, record: HostPromptRecord): void {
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
