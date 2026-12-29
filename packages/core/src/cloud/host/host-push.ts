import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RELAY_FEATURE_CLOUD_PUSH, type CloudPushKind, type CloudRelayMessage } from '../../relay/cloud-protocol.js';
import { toB64url } from '../encoding.js';
import type { CloudHost } from './cloud-host.js';
import { pushAllowed } from './host-admission.js';
import { openCards } from './host-journal-ops.js';
import type { RelayLink } from './relay-link.js';

/**
 * The cloud host's phone pushes (docs/system/self-hosted-cloud.md §5.1). It
 * sends the relay a kind and a random id, nothing else: the relay writes the
 * sentence and picks the phones.
 *
 * - A new Needs you card pushes once. It waits on disk until the relay
 *   answers, so a relay redeploy or a restart does not lose an alert, and the
 *   id stays the same so asking again alerts nobody twice.
 * - A host still in hold 2 minutes after start says it is waiting, and again
 *   daily. That is all it may say in hold (host-admission.ts `pushAllowed`).
 */

export type PushTimes = { tickMs: number; heldAfterMs: number; heldEveryMs: number; retryMs: number };
export const PUSH_TIMES: PushTimes = { tickMs: 1000, heldAfterMs: 2 * 60_000, heldEveryMs: 24 * 3_600_000, retryMs: 10 * 60_000 };
/** Cards waiting for the relay; past this the oldest goes. */
const MAX_PENDING = 50;

type Pending = { id: string; askId: string; kind: CloudPushKind };

const newId = (): string => toB64url(randomBytes(16));

class HostPush {
  private link: RelayLink | null = null;
  private relayPushes = false;
  private started = 0;
  /** When each id may be sent (again). */
  private readonly next = new Map<string, number>();
  private waiting = { id: newId(), at: 0 };

  constructor(private readonly host: CloudHost) {}

  private get times(): PushTimes {
    return { ...PUSH_TIMES, ...this.host.opts.pushTimes };
  }

  private path(): string {
    return join(this.host.store.dir, 'pushes.json');
  }

  private pending(): Pending[] {
    try {
      return existsSync(this.path()) ? (JSON.parse(readFileSync(this.path(), 'utf8')) as Pending[]) : [];
    } catch {
      return []; // half written: those alerts are gone, the next ones are not
    }
  }

  private save(rows: Pending[]): void {
    writeFileSync(this.path(), `${JSON.stringify(rows)}\n`, { mode: 0o600 });
  }

  start(link: RelayLink): void {
    this.link = link;
    this.started = performance.now();
    link.listen((msg) => this.hear(msg));
    const timer = setInterval(() => {
      if (this.host.store.stopped) return clearInterval(timer);
      this.flush();
    }, this.times.tickMs);
    timer.unref?.();
  }

  /** A card that was not open a moment ago. Never fails the card it is about. */
  card(askId: string, cardKind: string): void {
    if (this.host.store.stopped) return;
    const kind: CloudPushKind = cardKind === 'notice' || cardKind === 'sign-in' ? 'needs_you' : 'ask';
    try {
      const rows = [...this.pending().filter((row) => row.askId !== askId), { id: newId(), askId, kind }];
      // Past the cap an ask goes before a notice.
      while (rows.length > MAX_PENDING) rows.splice(Math.max(0, rows.findIndex((row) => row.kind === 'ask')), 1);
      this.save(rows);
    } catch (err) {
      this.host.say(`push: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.flush();
  }

  private hear(msg: CloudRelayMessage): void {
    if (this.host.store.stopped) return;
    if (msg.type === 'registered') {
      // An older relay says nothing here and would refuse the message.
      this.relayPushes = msg.features?.includes(RELAY_FEATURE_CLOUD_PUSH) === true;
      this.next.clear(); // unanswered on the last socket: ask again
      return;
    }
    if (msg.type !== 'cloud_push_ack') return;
    if (msg.result === 'limited' || msg.result === 'retry') {
      this.next.set(msg.id, performance.now() + this.times.retryMs);
      return;
    }
    this.next.delete(msg.id);
    if (msg.id === this.waiting.id) this.waiting = { id: newId(), at: performance.now() + this.times.heldEveryMs };
    const rows = this.pending();
    if (rows.some((row) => row.id === msg.id)) this.save(rows.filter((row) => row.id !== msg.id));
  }

  private flush(): void {
    try {
      if (!this.relayPushes || !this.host.relayLive()) return;
      const rows = this.pending();
      if (rows.length) {
        const open = openCards(this.host);
        const still = rows.filter((row) => row.askId in open);
        if (still.length !== rows.length) this.save(still);
        for (const row of still) this.ask(row.kind, row.id);
      }
      const due = Math.max(this.started + this.times.heldAfterMs, this.waiting.at);
      // Only a bound host has a phone to ask.
      if (this.host.state.owner && performance.now() >= due) this.ask('waiting', this.waiting.id);
    } catch (err) {
      this.host.say(`push: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private ask(kind: CloudPushKind, id: string): void {
    const now = performance.now();
    if (!pushAllowed(this.host.hostState, kind) || now < (this.next.get(id) ?? 0)) return;
    if (this.link?.send({ type: 'cloud_push', kind, id })) this.next.set(id, now + this.times.retryMs);
  }
}

const pushes = new WeakMap<CloudHost, HostPush>();

export function pushOf(host: CloudHost): HostPush {
  let push = pushes.get(host);
  if (!push) pushes.set(host, (push = new HostPush(host)));
  return push;
}
