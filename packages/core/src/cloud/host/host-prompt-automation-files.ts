/**
 * What the cloud host keeps of one prompt automation besides its approval
 * (docs/system/cloud-automations-prompts.md): the set of source files, the state
 * set and the connections' tokens, encrypted beside the command automations' and
 * gone with Lock, and the bundle a run is sent, made of them. The approval is
 * the store's (host-prompt-automation-store.ts).
 */
import { CLOUD_KEY_FOR, KEY_VALUE_MAX_CHARS, sourcesDigest, verifySet, type SignedSet } from '../automation/grant.js';
import { promptVersionOf } from '../automation/prompt-spec.js';
import type { PromptAutomationSpec } from '../automation/prompt-types.js';
import { runFilesProblem } from '../automation/run-uses-spec.js';
import { connectionsOf, type RunUses } from '../automation/run-uses.js';
import type { AutomationFile } from '../automation/types.js';
import { NEWER_SET, type CloudStateSet } from '../automation/upload-wire.js';
import { runDigest, runParts, type RunReturn } from '../workspace/run-folder-wire.js';
import type { CloudHost } from './cloud-host.js';
import { holdsConnectionToken, tokenHash } from './connection-release.js';
import { cloudState, macState, takenState, type HostStateRecord } from './host-automation-state.js';
import { AutomationRefusal, automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';

type SetRecord = { version: string; files: AutomationFile[] };

/** Hashes of run tokens since replaced or removed: one list for the host, so a copy stays withheld. */
const RETIRED = 'pr/retired';
const MAX_RETIRED = 100;

/** What a run was sent: kept with its note, so the same is sent again and only its own state comes back. */
export type SentFiles = {
  /** `runDigest` of the bundle, as `prompt-run` names it. */
  digest: string;
  /** The state set it carried (0: none). */
  stateSeq: number;
  /** `sourcesDigest` of the source files it carried. */
  sources: string;
};

export type CarriedBundle = SentFiles & { parts: string[] };

/** Whether a run needs files laid out before its turn. */
export const carriesFolder = (uses: RunUses): boolean =>
  uses.folder !== null || uses.command !== null || uses.source.length + uses.instructions.length + uses.state.length > 0;

/** Stored in one order, so the bundle made from them is the same bytes each time. */
const plain = (files: readonly AutomationFile[]): AutomationFile[] => files.map(({ path, role, mtimeMs, bytes }) => ({ path, role, mtimeMs, bytes }));

/** Why these are not state files of this run, or null. */
const stateProblem = (uses: RunUses, files: unknown): string | null => runFilesProblem({ source: [], instructions: [], state: uses.state }, files);

export class HostPromptFiles {
  constructor(private readonly host: CloudHost) {}

  private note<T>(folder: 'ps' | 'pt' | 'pk', id: string): T | null {
    return automationStore(this.host).note<T>(`${folder}/${hashName(id)}`);
  }

  private keep(folder: 'ps' | 'pt' | 'pk', id: string, value: unknown): void {
    automationStore(this.host).setNote(`${folder}/${hashName(id)}`, value);
  }

  set(id: string): SetRecord | null {
    return this.note<SetRecord>('ps', id);
  }

  state(id: string): HostStateRecord | null {
    return this.note<HostStateRecord>('pt', id);
  }

  /** The state set as the owner Mac reads it, or null. */
  stateSet(id: string): CloudStateSet | null {
    const held = this.state(id);
    if (!held) return null;
    const { at: _at, ...set } = held;
    return set;
  }

  key(id: string, name: string): string | null {
    return this.note<Record<string, string>>('pk', id)?.[name] ?? null;
  }

  /** Whether `value` holds a token kept for any automation's runs, now or once. */
  holdsToken(value: string): boolean {
    const notes = automationStore(this.host);
    const held = notes.noteNames('pk').flatMap((name) => Object.values(notes.note<Record<string, string>>(name) ?? {}));
    return held.some((token) => value.includes(token)) || holdsConnectionToken(value, new Map(), notes.note<string[]>(RETIRED) ?? []);
  }

  /** Remember the tokens of `id` that `keep` no longer holds. Written before they go. */
  private retire(id: string, keep: Record<string, string>): void {
    const gone = Object.entries(this.note<Record<string, string>>('pk', id) ?? {}).flatMap(([name, value]) => (keep[name] === value ? [] : [tokenHash(value)]));
    if (gone.length === 0) return;
    const notes = automationStore(this.host);
    notes.setNote(RETIRED, [...new Set([...(notes.note<string[]>(RETIRED) ?? []), ...gone])].slice(-MAX_RETIRED));
  }

  remove(id: string): void {
    this.retire(id, {});
    for (const folder of ['ps', 'pt', 'pk'] as const) this.keep(folder, id, null);
  }

  /** The source files of one upload, under the owner's signature over exactly these contents and this spec. */
  checkSet(raw: SignedSet, spec: PromptAutomationSpec, files: readonly AutomationFile[], after: number): { record: SetRecord; at: number } {
    const signed = verifySet(raw, { signer: this.host.state.owner ?? '', host: this.host.identity.publicKey });
    const sources = plain(files.filter((f) => f.role === 'source'));
    const version = promptVersionOf(spec, sources);
    if (!signed || signed.id !== spec.id || signed.version !== version) {
      throw new AutomationRefusal('this set of files is not signed by the owner Mac for this approval');
    }
    if (signed.at <= after) throw new AutomationRefusal(NEWER_SET);
    return { record: { version, files: sources }, at: signed.at };
  }

  /** A new approval's upload: every file it reads, and what state there is. Refused before anything is written. */
  checkFiles(uses: RunUses, files: unknown): AutomationFile[] {
    const problem = runFilesProblem(uses, files);
    if (problem) throw new AutomationRefusal(problem);
    return files as AutomationFile[];
  }

  /** A new set under the held approval: the source files, and nothing else. */
  checkSources(uses: RunUses, files: unknown): AutomationFile[] {
    return this.checkFiles({ ...uses, state: [] }, files);
  }

  /** The connections' tokens: those held, with what arrived over them, and no other name. */
  keysFor(uses: RunUses, id: string, given: Record<string, string>): Record<string, string> {
    const all = { ...this.note<Record<string, string>>('pk', id), ...given };
    return Object.fromEntries(
      connectionsOf(uses).flatMap((service) => {
        const name = CLOUD_KEY_FOR[service];
        const value = all[name];
        return value && value.length <= KEY_VALUE_MAX_CHARS ? [[name, value]] : [];
      }),
    );
  }

  putSet(id: string, record: SetRecord): void {
    this.keep('ps', id, record);
  }

  putKeys(id: string, keys: Record<string, string>): void {
    this.retire(id, keys);
    this.keep('pk', id, keys);
  }

  /**
   * With a new approval. The host's own state stays where the approval names the
   * same state files; otherwise the Mac's is where the cloud starts from.
   */
  putApprovedState(id: string, before: readonly string[] | null, spec: PromptAutomationSpec, files: readonly AutomationFile[]): void {
    const held = this.state(id);
    const same = before !== null && [...before].sort().join('\n') === [...spec.uses.state].sort().join('\n');
    if (held && same) return;
    this.keep('pt', id, macState(held, plain(files.filter((f) => f.role === 'state')), this.host.now()));
  }

  /** The state after a Mac run that counted, `ago` ms ago. A state the cloud saved since then stays. */
  putMacState(uses: RunUses, id: string, files: unknown, ago: number): void {
    const problem = stateProblem(uses, files);
    if (problem) throw new AutomationRefusal(problem);
    const held = this.state(id);
    if (held?.from === 'cloud' && held.at > this.host.now() - Math.max(0, ago)) return;
    this.keep('pt', id, macState(held, plain(files as AutomationFile[]), this.host.now()));
  }

  /** The Mac has written the cloud's set `seq` into its folder. */
  took(id: string, seq: number): void {
    const taken = takenState(this.state(id), seq);
    if (taken) this.keep('pt', id, taken);
  }

  /** What the host does not hold for this approval. */
  incomplete(spec: PromptAutomationSpec): string[] {
    const set = this.set(spec.id);
    return [
      ...(set && set.version === promptVersionOf(spec, set.files) ? [] : ['set of the files']),
      ...connectionsOf(spec.uses)
        .map((service) => CLOUD_KEY_FOR[service])
        .filter((name) => !this.key(spec.id, name))
        .map((name) => `value for ${name}`),
    ];
  }

  /** What one run of this spec is sent before its turn; null when it needs none. */
  bundle(spec: PromptAutomationSpec, run: string): CarriedBundle | null {
    if (!carriesFolder(spec.uses)) return null;
    const set = this.set(spec.id);
    if (!set || set.version !== promptVersionOf(spec, set.files)) throw new Error('your cloud does not hold the files this automation approved');
    const state = this.state(spec.id);
    const parts = runParts({ v: 2, run, home: spec.home, uses: spec.uses, files: [...set.files, ...(state?.files ?? [])] });
    return { parts, digest: runDigest(parts.join('')), stateSeq: state?.seq ?? 0, sources: sourcesDigest(set.files) };
  }

  /**
   * The state a counted run returned, as the cloud's next set. Returns why it
   * could not be kept, or null. A set the Mac replaced during the run stays:
   * this run says nothing of it.
   */
  keepState(spec: PromptAutomationSpec, sent: SentFiles, left: Pick<RunReturn, 'state' | 'command' | 'problem'>): string | null {
    if (!spec.uses.state.length) return null;
    const held = this.state(spec.id);
    if ((held?.seq ?? 0) !== sent.stateSeq) return null;
    // A command of its own that did not succeed may have left its files half written.
    if (spec.uses.command && !left.command?.counted) return 'its command did not succeed';
    const returned = left.state;
    if (!returned) return left.problem ? `your cloud workspace could not collect its state: ${left.problem}` : 'your cloud workspace returned no state';
    const problem = stateProblem(spec.uses, returned);
    if (problem) return problem;
    try {
      this.keep('pt', spec.id, cloudState(held, plain(returned), [sent.sources], this.host.now()));
    } catch (err) {
      if (err instanceof AutomationRefusal) return err.message;
      throw err;
    }
    return null;
  }
}
