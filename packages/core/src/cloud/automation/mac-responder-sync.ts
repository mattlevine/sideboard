/**
 * Keeps the cloud host's responders as the person approved them
 * (docs/system/cloud-automations-responder-setup.md). It runs inside the
 * automation sync's pass, so the two never send at once. A responder the Mac
 * turned off, has no record of, or whose cloud runs stopped is turned off there.
 */
import { cloudRunsRecord } from '../../store/schedule-cloud.js';
import {
  dropResponderRecord,
  readResponderRecords,
  readResponderSecrets,
  responderRecord,
  setResponderSecrets,
  type ResponderRecord,
} from '../../store/schedule-responder.js';
import type { CloudClient } from '../client/cloud-client.js';
import { sendInParts } from '../client/mirror-client.js';
import { MIRROR_PART_CHARS } from '../mirror-wire.js';
import { approvedSetup } from './mac-responder.js';
import type { HostResponderRow, ResponderCommand } from './responder-setup.js';
import { STALE_APPROVAL } from './upload-wire.js';

export class MacResponderSync {
  private rows = new Map<string, HostResponderRow>();
  /** Signatures of approvals the host has moved past. */
  private readonly stale = new Set<string>();
  readonly problems = new Map<string, string>();
  /** The newest time the host has for a responder, as far as this session saw: the next approval signs past it. */
  private seen = 0;

  constructor(private readonly deps: { now: () => number; changed?: () => void }) {}

  /** What the host says it holds, from its automation list. */
  listed(rows: unknown): void {
    this.rows = new Map((Array.isArray(rows) ? (rows as HostResponderRow[]) : []).map((row) => [row.id, row]));
    for (const row of this.rows.values()) this.saw(row.approvedAt);
  }

  newest(): number {
    return this.seen;
  }

  private saw(at: number): void {
    if (Number.isSafeInteger(at)) this.seen = Math.max(this.seen, at);
  }

  clear(): void {
    this.rows.clear();
    this.problems.clear();
    this.seen = 0; // another host has its own
  }

  hostRow(id: string): HostResponderRow | null {
    return this.rows.get(id) ?? null;
  }

  /** A turn-off the host has yet to hear: a quit sends it first. */
  owes(): boolean {
    return readResponderRecords().some((record) => record.removed);
  }

  /**
   * `held`: the host has the automation, so it can take its responder.
   * `manages`: this copy of Sideboard approved the cloud runs, so a responder
   * it has no record of is its to turn off. Another copy leaves those alone.
   */
  async run(client: CloudClient, held: (id: string) => boolean, manages: boolean): Promise<void> {
    const records = new Map(readResponderRecords().map((record) => [record.id, record]));
    for (const id of new Set([...records.keys(), ...(manages ? this.rows.keys() : [])])) {
      const before = this.problems.get(id);
      try {
        await this.one(client, id, records.get(id) ?? null, held);
        this.problems.delete(id);
      } catch (err) {
        this.problems.set(id, err instanceof Error ? err.message : String(err));
      }
      if (this.problems.get(id) !== before) this.deps.changed?.();
    }
  }

  private async one(client: CloudClient, id: string, record: ResponderRecord | null, held: (id: string) => boolean): Promise<void> {
    const cloud = cloudRunsRecord(id);
    if (!record || record.removed || !cloud?.approval || cloud.removed) {
      // Sent even when the host holds nothing: an approval from before it is then refused.
      // Later than the approval it stops, even if this Mac's clock went back.
      const at = Math.max(record?.offAt ?? this.deps.now(), (this.rows.get(id)?.approvedAt ?? 0) + 1, (record?.approval?.at ?? 0) + 1);
      await this.send(client, id, { cmd: 'responder-off', id, at });
      // Approved again while that was on its way: the next pass sends it.
      if ((responderRecord(id)?.approval?.sig ?? null) !== (record?.approval?.sig ?? null)) return;
      dropResponderRecord(id);
      setResponderSecrets(id, {});
      return;
    }
    if (!approvedSetup(record, { signer: client.device.publicKey, host: client.hostKey! })) {
      throw new Error('Approve the responder again');
    }
    const approval = record.approval!;
    if (this.stale.has(approval.sig)) throw new Error(`Approve the responder again: ${STALE_APPROVAL}`);
    const row = this.rows.get(id);
    if (!held(id) || (row?.approvedAt === approval.at && row.ready)) return;
    const saved = readResponderSecrets(id);
    const keys = Object.fromEntries(approval.setup.keys.map((k) => [k.name, saved[k.name] ?? '']));
    const missing = Object.keys(keys).find((name) => !keys[name]);
    if (missing) throw new Error(`Add a value for the key ${missing} and approve again`);
    try {
      await this.send(client, id, { cmd: 'responder-put', approval, keys });
    } catch (err) {
      if (err instanceof Error && err.message.includes(STALE_APPROVAL)) this.stale.add(approval.sig);
      throw err;
    }
  }

  private async send(client: CloudClient, id: string, command: ResponderCommand): Promise<void> {
    const text = JSON.stringify(command);
    const parts: string[] = [];
    for (let at = 0; at < text.length; at += MIRROR_PART_CHARS) parts.push(text.slice(at, at + MIRROR_PART_CHARS));
    const row = (await sendInParts(client, { type: 'automation-part', ok: 'automation-ok' }, parts)) as HostResponderRow | null;
    if (row) this.rows.set(id, row);
    else this.rows.delete(id);
    this.saw(row ? row.approvedAt : command.cmd === 'responder-off' ? command.at : 0);
    this.deps.changed?.();
  }
}
