/**
 * Getting one Slack message to one Mac: offer it, take the first claim, and hold
 * it (relay-held) while no Mac can take it. The hub owns sockets and sessions.
 */
import { SLACK_HELD_FULL_REPLY, slackDroppedReply, slackHeldReply } from './app-home.js';
import { SlackEventDeduper } from './events-api.js';
import { SLACK_HELD_TTL_MS, SlackHeldQueue, type SlackHeldMessage } from './relay-held.js';
import type { SlackRelaySession, SlackRelaySocket } from './relay-hub.js';
import {
  newSlackRelayEventId,
  slackRelaySessionKey,
  slackRelayUserKey,
  type SlackRelayServerMessage,
} from './relay-protocol.js';
import { isSlackStopCommand, type SlackInboundMessage } from './socket-mode.js';

/** A desktop claims as soon as an event arrives; silence this long means it is asleep. */
export const SLACK_CLAIM_TIMEOUT_MS = 10_000;

/** `Personal: …` / `@Work: …` / `to work: …` → route to that Mac. */
export function parseSlackDeviceDestination(text: string): {
  label: string | null;
  rest: string;
} {
  const m = text.match(/^\s*(?:to\s+)?(?:@|#)?([A-Za-z][\w-]{0,63})\s*[:：]\s*/);
  if (!m) return { label: null, rest: text };
  return { label: m[1]!, rest: text.slice(m[0].length) };
}

/** No label goes anywhere; a label only to the Mac with that name. */
function addressedTo(message: SlackInboundMessage, deviceLabel: string): boolean {
  const { label } = parseSlackDeviceDestination(message.text);
  return !label || label.toLowerCase() === deviceLabel.toLowerCase();
}

const userKeyOf = (message: SlackInboundMessage) =>
  slackRelayUserKey(message.teamId, message.userId ?? '');

export interface SlackDeliveryHost {
  /** The socket a session is on now. */
  socketFor(sessionKey: string): SlackRelaySocket | undefined;
  sessionsForUser(teamId: string, userId: string): SlackRelaySession[];
  send(socket: SlackRelaySocket, msg: SlackRelayServerMessage): void;
  reply(message: SlackInboundMessage, text: string): void;
  /** Close a socket that did not answer; returns what that orphaned. */
  release(socket: SlackRelaySocket): SlackHeldMessage[];
  log(line: string): void;
}

/** An offered event no Mac has claimed yet. Deleted on claim, so later claims are denied. */
type PendingClaim = {
  /** Session keys that were offered this event, with the socket it went to. */
  offered: Map<string, SlackRelaySocket>;
  received: SlackHeldMessage;
  timer: ReturnType<typeof setTimeout>;
};

export class SlackRelayDelivery {
  private readonly pending = new Map<string, PendingClaim>();
  private readonly held = new SlackHeldQueue((userKey) =>
    this.host.log(`held message expired ${userKey}`),
  );
  /** Ids of every message taken in, for as long as one can be held. No text. */
  private readonly seen = new SlackEventDeduper(SLACK_HELD_TTL_MS);
  private inboundSeq = 0;

  constructor(
    private readonly host: SlackDeliveryHost,
    private readonly claimTimeoutMs: number = SLACK_CLAIM_TIMEOUT_MS,
  ) {}

  /**
   * Take in a message from Slack; null for a replay. Slack can send one post
   * twice (a mention in a group DM is also a message). A `stop` drops the
   * waiting work here, whether or not a Mac is online to hear it.
   */
  receive(message: SlackInboundMessage): SlackHeldMessage | null {
    if (this.seen.duplicate(`${message.teamId}:${message.channelId}:${message.ts}`)) return null;
    const received = { message, seq: ++this.inboundSeq, receivedAt: Date.now(), told: false };
    return { ...received, cancelled: this.cancelWaiting(message) };
  }

  /** Drop what is held, or offered and not yet claimed, ahead of a `stop`. */
  private cancelWaiting(stop: SlackInboundMessage): number {
    const { label, rest } = parseSlackDeviceDestination(stop.text);
    if (!isSlackStopCommand(rest)) return 0;
    const userKey = userKeyOf(stop);
    const needle = label?.toLowerCase();
    const scoped = (m: SlackInboundMessage) =>
      !needle || parseSlackDeviceDestination(m.text).label?.toLowerCase() === needle;
    let dropped = this.held.take(userKey, scoped).length;
    for (const [eventId, pending] of this.pending) {
      const { message } = pending.received;
      if (userKeyOf(message) !== userKey || !scoped(message)) continue;
      clearTimeout(pending.timer);
      this.pending.delete(eventId);
      dropped += 1;
    }
    return dropped;
  }

  /** For a `stop` a Mac will hear now: say what the relay dropped. */
  announceDropped(stop: SlackHeldMessage): void {
    if (!stop.cancelled) return;
    this.host.reply(stop.message, slackDroppedReply(stop.cancelled));
    stop.cancelled = 0;
  }

  offer(targets: SlackRelaySession[], received: SlackHeldMessage, wasHeld: boolean): void {
    const eventId = newSlackRelayEventId();
    const timer = setTimeout(() => this.handleUnclaimed(eventId), this.claimTimeoutMs);
    timer.unref?.();
    this.pending.set(eventId, {
      offered: new Map(
        targets.map((s) => [slackRelaySessionKey(s.teamId, s.userId, s.deviceId), s.socket]),
      ),
      received,
      timer,
    });

    const { label, rest } = parseSlackDeviceDestination(received.message.text);
    const message: SlackInboundMessage = {
      ...received.message,
      ...(label ? { text: rest } : {}),
      ...(wasHeld ? { held: true } : {}),
    };
    this.host.log(
      `fan-out ${eventId} → ${targets.map((s) => s.deviceLabel || s.deviceId).join(', ')}${label ? ` (dest ${label})` : ''}${wasHeld ? ' (held)' : ''}`,
    );
    for (const session of targets) {
      this.host.send(session.socket, { type: 'event', eventId, message });
    }
  }

  /** `keys` are the sessions registered on `socket`. */
  claim(socket: SlackRelaySocket, keys: Iterable<string>, eventId: string): void {
    const pending = this.pending.get(eventId);
    const key = [...keys].find((k) => pending?.offered.get(k) === socket);
    if (!pending || !key) {
      this.host.send(socket, { type: 'claim_denied', eventId });
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(eventId);
    this.host.send(socket, { type: 'claim_ok', eventId });
    this.host.log(`claim_ok ${eventId} → ${key}`);
  }

  /** Unclaimed events whose every offered socket is gone. */
  takeOrphaned(): SlackHeldMessage[] {
    const orphaned: SlackHeldMessage[] = [];
    for (const [eventId, pending] of this.pending) {
      const live = [...pending.offered].some(([key, socket]) => this.host.socketFor(key) === socket);
      if (live) continue;
      clearTimeout(pending.timer);
      this.pending.delete(eventId);
      orphaned.push(pending.received);
    }
    return orphaned;
  }

  /** A sleeping Mac's socket stays open, so an unanswered offer is the sign it is gone. */
  private handleUnclaimed(eventId: string): void {
    const pending = this.pending.get(eventId);
    if (!pending) return;
    this.pending.delete(eventId);
    this.host.log(`unclaimed ${eventId} — hold`);
    const unanswered = [...pending.offered]
      .filter(([key, socket]) => this.host.socketFor(key) === socket)
      .map(([, socket]) => socket);
    const orphaned = [pending.received];
    for (const socket of new Set(unanswered)) orphaned.push(...this.host.release(socket));
    this.holdAll(orphaned);
  }

  /**
   * Queue messages nobody can take now, hand any to a Mac that can, and tell
   * Slack about the ones still waiting.
   */
  holdAll(messages: SlackHeldMessage[]): void {
    const replies: Array<{
      received: SlackHeldMessage;
      userKey: string;
      text: string;
      kept: boolean;
    }> = [];
    const users = new Map<string, { teamId: string; userId: string }>();
    // Ones already accepted go back first, so a newer arrival cannot take their place.
    const ordered = [...messages].sort((a, b) => Number(b.told) - Number(a.told) || a.seq - b.seq);
    for (const received of ordered) {
      const { teamId } = received.message;
      const userId = received.message.userId?.trim() ?? '';
      const userKey = userKeyOf(received.message);
      users.set(userKey, { teamId, userId });

      const out = received.told ? 0 : this.outstanding(userKey);
      const kept = this.held.add(userKey, received, out);
      if (kept && received.told) continue;
      const { label } = parseSlackDeviceDestination(received.message.text);
      const text = kept
        ? slackHeldReply({
            label: label ?? undefined,
            waiting: this.held.size(userKey) + out,
            cancelled: received.cancelled,
          })
        : SLACK_HELD_FULL_REPLY;
      if (!kept) this.host.log(`held queue full for ${userKey} — not held`);
      replies.push({ received, userKey, text, kept });
    }

    for (const { teamId, userId } of users.values()) {
      for (const session of this.host.sessionsForUser(teamId, userId)) this.deliverHeld(session);
    }
    for (const { received, userKey, text, kept } of replies) {
      // Already handed to a Mac: there is nothing to announce.
      if (kept && !this.held.has(userKey, received.message)) continue;
      received.told = true;
      this.host.reply(received.message, text);
    }
  }

  /** That person's offers no Mac has claimed yet; each may come back to the queue. */
  private outstanding(userKey: string): number {
    return [...this.pending.values()].filter((p) => userKeyOf(p.received.message) === userKey).length;
  }

  deliverHeld(session: SlackRelaySession): void {
    const userKey = slackRelayUserKey(session.teamId, session.userId);
    for (const received of this.held.take(userKey, (m) => addressedTo(m, session.deviceLabel))) {
      this.offer([session], received, true);
    }
  }

  dropTeam(teamId: string): void {
    this.held.dropTeam(teamId);
    for (const [eventId, pending] of this.pending) {
      if (pending.received.message.teamId !== teamId) continue;
      clearTimeout(pending.timer);
      this.pending.delete(eventId);
    }
  }
}
