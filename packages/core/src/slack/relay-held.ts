import type { SlackInboundMessage } from './socket-mode.js';

export const SLACK_HELD_MAX_PER_USER = 20;
export const SLACK_HELD_TTL_MS = 24 * 60 * 60 * 1000;

/** A Slack message as the relay got it, before any label is stripped. */
export interface SlackHeldMessage {
  message: SlackInboundMessage;
  /** Arrival order across the relay. */
  seq: number;
  receivedAt: number;
  /** Slack has been told this one is held. */
  told: boolean;
  /** A `stop` dropped this many, and Slack has not heard yet. */
  cancelled?: number;
}

type Entry = { held: SlackHeldMessage; timer: ReturnType<typeof setTimeout> };

const sameMessage = (a: SlackInboundMessage, b: SlackInboundMessage) =>
  a.channelId === b.channelId && a.ts === b.ts;

/**
 * Messages waiting for a Mac, per `teamId:userId`. Memory only: a relay restart
 * loses them. Each is deleted 24 h after the relay got it.
 */
export class SlackHeldQueue {
  private readonly byUser = new Map<string, Entry[]>();

  constructor(private readonly onExpired: (userKey: string) => void = () => undefined) {}

  has(userKey: string, message: SlackInboundMessage): boolean {
    return (this.byUser.get(userKey) ?? []).some((e) => sameMessage(e.held.message, message));
  }

  size(userKey: string): number {
    return this.byUser.get(userKey)?.length ?? 0;
  }

  /** False at the cap. `reserved` counts that person's messages still out to a Mac. */
  add(userKey: string, held: SlackHeldMessage, reserved = 0): boolean {
    const entries = this.byUser.get(userKey) ?? [];
    if (entries.length + reserved >= SLACK_HELD_MAX_PER_USER) return false;
    const left = held.receivedAt + SLACK_HELD_TTL_MS - Date.now();
    if (left <= 0) {
      this.onExpired(userKey);
      return true;
    }
    const timer = setTimeout(() => {
      this.take(userKey, (m) => sameMessage(m, held.message));
      this.onExpired(userKey);
    }, left);
    timer.unref?.();
    entries.push({ held, timer });
    entries.sort((a, b) => a.held.seq - b.held.seq);
    this.byUser.set(userKey, entries);
    return true;
  }

  /** Remove and return the matching messages, oldest first. */
  take(userKey: string, match: (message: SlackInboundMessage) => boolean): SlackHeldMessage[] {
    const taken: SlackHeldMessage[] = [];
    const kept: Entry[] = [];
    for (const entry of this.byUser.get(userKey) ?? []) {
      if (!match(entry.held.message)) {
        kept.push(entry);
        continue;
      }
      clearTimeout(entry.timer);
      taken.push(entry.held);
    }
    if (kept.length) this.byUser.set(userKey, kept);
    else this.byUser.delete(userKey);
    return taken;
  }

  dropTeam(teamId: string): void {
    for (const userKey of [...this.byUser.keys()]) {
      if (userKey.startsWith(`${teamId}:`)) this.take(userKey, () => true);
    }
  }
}
