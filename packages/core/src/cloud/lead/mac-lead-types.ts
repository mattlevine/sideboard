import type { Thread } from '../../types/thread.js';
import type { MirroredWorkspace } from './eligibility.js';
import type { Stamp } from './fence.js';
import type { ProcessOps } from './process-tree.js';
import type { Watchdog, WatchdogEvents } from './watchdog-client.js';
import type { LeadCommand, LeadRow, LeadTimes } from './wire.js';

/** What {@link MacLead} is given, and what it shows (mac-lead.ts). */

export type LeadTurns = {
  /** The chat's turn runs in this process. */
  own: (thread: Thread) => boolean;
  /** End the turn, keeping the queue. */
  stop: (threadId: string) => void;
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
};

/** What the person sees of one checkout that is not simply running here. */
export type LeadView = {
  path: string;
  state: 'paused' | 'cloud' | 'unconfirmed' | 'kept';
  /** When the cloud continues a paused turn, or took over. This Mac's clock. */
  at: number | null;
};
