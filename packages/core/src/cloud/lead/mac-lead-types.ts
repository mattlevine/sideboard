import type { Thread } from '../../types/thread.js';
import type { Claim, MirroredWorkspace } from './eligibility.js';
import { fenceKey } from './fence-file.js';
import type { Stamp } from './fence.js';
import type { MacHandback } from './mac-handback.js';
import type { ProcessOps } from './process-tree.js';
import type { Watchdog, WatchdogEvents } from './watchdog-client.js';
import type { LeadCommand, LeadRow, LeadTimes } from './wire.js';

/** What {@link MacLead} is given, and what it shows (mac-lead.ts). */

export type LeadTurns = {
  /** The chat's turn runs in this process. */
  own: (thread: Thread) => boolean;
  /** End the turn, keeping the queue. `why` is recorded on the chat: the person did not stop it. */
  stop: (threadId: string, why: string) => void;
  note: (threadId: string, text: string) => void;
  /** Queues that were held may start. */
  adopt: () => void;
};

export type MacLeadDeps = {
  dir: () => string;
  /** The approved cloud host, or null: then nothing is fenced. */
  host: () => string | null;
  connected: () => boolean;
  /** Send inside the owner session. `held`: the host is waiting for a device, and takes nothing over meanwhile. */
  request: (command: LeadCommand & { rid: string }) => Promise<{ rid: string; workspaces: LeadRow[] } | 'held'>;
  /** A round trip to the relay: true when it says the host is not connected to it now. */
  hostAway: () => Promise<boolean>;
  /** Null until the list is built (`mac-mirror.ts`). */
  mirrored: () => MirroredWorkspace[] | null;
  threads: () => Thread[];
  turns: LeadTurns;
  startWatchdog: (events: WatchdogEvents) => Promise<Watchdog>;
  ops?: ProcessOps;
  times?: LeadTimes;
  now?: () => Stamp;
  changed?: () => void;
  /** When the cloud last held a workspace's files as they are (`mac-mirror-files.ts`). Null: never. */
  filesAt?: (workspaceId: string) => number | null;
  /** The same for one with nothing running. `off`: the person has not let idle workspaces be copied. */
  idleFilesAt?: (workspaceId: string, chats: readonly Thread[]) => number | 'off' | null;
  /** Takes work back from the cloud (mac-handback.ts). Absent: what the cloud leads stays there. */
  handback?: MacHandback;
};

/** What the person sees of one checkout that is not simply running here. */
export type LeadView = {
  path: string;
  /** `returned`: back on this Mac, with something to look at. `uncovered`: running here as usual, with something to say about the cloud. */
  state: 'paused' | 'cloud' | 'unconfirmed' | 'kept' | 'returned' | 'uncovered';
  /** When the cloud continues a paused turn, or took over. This Mac's clock. */
  at: number | null;
  /** Started in the cloud, so never taken over: `note` says why it has not come to this Mac. */
  born?: boolean;
  /** Why the cloud is not continuing it, or would not. */
  why?: string;
  /** `why` is what stopped a takeover that was tried. */
  failed?: boolean;
  /** `why` is only a limit that passes by itself: the cloud continues this once it allows. */
  queued?: boolean;
  /** With `queued`: it is the hourly create limit, not that the cloud is full. */
  hourly?: boolean;
  /** Why the work is not back yet, or what came of bringing it back. */
  note?: string;
  paths?: string[];
  /** The paths can be released into the checkout. */
  release?: boolean;
  /** Nothing has come back until they are. */
  pending?: boolean;
  /** A chat here says it, so it has no card of its own in Needs you (mac-chat-cloud.ts). */
  onChat?: true;
  /** Paused: the cloud has the lead and has not started it yet. If it gives it back, it goes on here. */
  starting?: boolean;
  /** The cloud leads and could not give it back: the person may keep working here, and both histories are kept. */
  stuck?: boolean;
};

/** What the beat says it fences, by checkout: the number each is armed on. */
export type Armed = Map<string, { id: string; epoch: number; path: string; ready?: true; noIdle?: true }>;

/** A beat, or the word that this Mac stopped: each listed workspace, its running chats, and the number it is armed on. */
export function leadCommand(boot: string, claims: Claim[], armed: Armed, seq: number): { boot: string; seq: number; rid: string; workspaces: LeadCommand['workspaces'] } {
  return {
    boot,
    seq,
    rid: `${boot}-${seq}`,
    workspaces: claims.map((c) => {
      const held = armed.get(fenceKey(c.path));
      return { id: c.id, running: c.stays ? [] : c.running.map((t) => t.id), ...(held ? { armed: held.epoch } : {}), ...(held?.ready ? { ready: true as const } : {}), ...(held?.noIdle ? { noIdle: true as const } : {}) };
    }),
  };
}
