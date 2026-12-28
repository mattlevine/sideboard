import { CUT_OFF_STOP_PREFIX } from '../../orchestrator/stop-reason.js';
import { appendMessage, listThreads } from '../../store/thread-store.js';
import type { Thread } from '../../types/thread.js';
import type { CloudClient } from '../client/cloud-client.js';
import { cloudLink } from '../cloud-led.js';
import { macCloudDir, readMacCloudState } from '../mac-state.js';
import { chatsIn, type MirroredWorkspace } from './eligibility.js';
import { MacHandback, type HandbackIO, type HandbackJob } from './mac-handback.js';
import { MacLead, type LeadTurns, type LeadView, type MacLeadDeps } from './mac-lead.js';
import { startWatchdog } from './watchdog-client.js';
import { parseLeadState } from './wire.js';

/** {@link MacLead} as the desktop runs it (docs/system/self-hosted-cloud.md §25.3, F11). */

const REQUEST_MS = 10_000;
const AWAY_MS = 5000;
const NOTE_WAIT_MS = 2000;

/** The Mac's side of the messages, over the owner's session. */
export function leadLink(client: () => CloudClient | null): Pick<MacLeadDeps, 'connected' | 'request' | 'hostAway'> {
  return {
    connected: () => Boolean(client()?.role),
    request: async (command) => {
      const c = client();
      if (!c?.role) throw new Error('your cloud host is not connected');
      const reply = await c.request(command, ['lead-state', 'held'], REQUEST_MS).catch((err: unknown) => {
        // A half-open connection answers nothing and never says it closed: give it up, and the agent attaches again.
        if (err instanceof Error && err.message.endsWith('timed out')) c.close();
        throw err;
      });
      if (reply.type === 'held') return 'held';
      return { rid: String(reply.rid ?? ''), workspaces: parseLeadState(reply) };
    },
    hostAway: async () => {
      const c = client();
      // With the host listed online, attaching again would drop the session being opened.
      if (!c || c.hostOnline || !c.isOpen()) return false;
      try {
        await c.reattach(AWAY_MS, true);
      } catch {
        return false;
      }
      return !c.hostOnline;
    },
  };
}

/** A handback's messages: the same owner session, and answers that may take a woken machine's while. */
export function handbackRequest(client: () => CloudClient | null): HandbackIO['request'] {
  return async (command, types, timeoutMs) => {
    const c = client();
    if (!c?.role) throw new Error('your cloud host is not connected');
    const reply = await c.request(command, types, timeoutMs);
    if (reply.type === 'held') throw new Error('your cloud host is waiting for one of your devices');
    return reply;
  };
}

type Orch = {
  sendHost(): { activeTurns: { has(id: string): boolean }; startingTurns: { has(id: string): boolean } };
  stop(id: string, opts: { clearQueue: boolean; notifyParent: boolean; reason: string }): unknown;
  adoptPersistedQueues(): void;
  on(listener: (event: Parameters<MacLead['onEvent']>[0]) => void): () => void;
};

/**
 * Ending a turn and saying why. The note goes after what the stopped turn still
 * writes, or the next turn would not be told of it.
 */
export function leadTurns(orch: Orch): LeadTurns & { flush: () => void; dispose: () => void } {
  const waiting = new Map<string, { texts: string[]; timer: ReturnType<typeof setTimeout> }>();
  const own = (thread: Pick<Thread, 'id'>) => {
    const { activeTurns, startingTurns } = orch.sendHost();
    return activeTurns.has(thread.id) || startingTurns.has(thread.id);
  };
  const say = (id: string, text: string) => {
    try {
      appendMessage(id, { role: 'agent', text, ts: new Date().toISOString() });
    } catch {
      // Archived meanwhile: nothing to tell.
    }
  };
  const write = (id: string) => {
    const held = waiting.get(id);
    if (!held) return;
    waiting.delete(id);
    clearTimeout(held.timer);
    for (const text of held.texts) say(id, text);
  };
  const unlisten = orch.on((event) => {
    if (event.type === 'turn_finished') write(event.threadId);
  });
  const ending = new Set<string>();
  return {
    own,
    stop: (id, why) => {
      if (own({ id })) ending.add(id);
      orch.stop(id, { clearQueue: false, notifyParent: false, reason: `${CUT_OFF_STOP_PREFIX}${why}` });
    },
    note: (id, text) => {
      if (!ending.delete(id)) return say(id, text);
      const held = waiting.get(id);
      if (held) return void held.texts.push(text);
      const timer = setTimeout(() => write(id), NOTE_WAIT_MS);
      timer.unref?.();
      waiting.set(id, { texts: [text], timer });
    },
    adopt: () => orch.adoptPersistedQueues(),
    flush: () => [...waiting.keys()].forEach(write),
    dispose: unlisten,
  };
}

export type MacLeadHandle = {
  /** Call once the desktop is up. It does nothing until there is an approved cloud host. */
  start: () => Promise<void>;
  views: () => LeadView[];
  /** Cloud-made returns that keep failing (mac-chat-cloud.ts puts each on its chat). */
  stalled: () => ReturnType<MacLead['stalled']>;
  keep: (path: string) => boolean;
  /** "Stop cloud and bring it back". */
  takeBack: (path: string) => Promise<void>;
  /** A workspace created in the cloud comes to this Mac (born-return.ts). Nothing until started. */
  pickup: (job: HandbackJob) => Promise<void>;
  /** Finish one the host had accepted when this Mac stopped. Nothing until started. */
  recover: () => Promise<void>;
  /** A cloud-made return that could not be tried (born-return.ts). */
  failed: (job: HandbackJob, why: string) => void;
  /** Held paths of a return: release them into the checkout, or keep this Mac's versions. */
  release: (path: string) => Promise<void>;
  dismiss: (path: string) => Promise<void>;
  /** A message the person typed on this desktop, before it is sent. */
  typed: (path: string) => void;
  sleep: () => Promise<void>;
  wake: () => Promise<void>;
  /** Whether a quit or a restart must wait for {@link quit}. */
  fencing: () => boolean;
  quit: (reason: 'quit' | 'restart') => Promise<void>;
};

type Input = {
  client: () => CloudClient | null;
  dir: () => string;
  workspaces: () => MirroredWorkspace[] | null;
  filesAt?: (workspaceId: string) => number | null;
  idleFilesAt?: (workspaceId: string, chats: readonly Thread[]) => number | 'off' | null;
  /** The folder a chat's harness keeps sessions under. */
  configHome: (thread: Thread) => string;
  /** Chats that came back from the cloud: the mirror sends their sessions again. */
  returned?: (chatIds: string[]) => void;
  changed?: () => void;
};

/** The chats whose turns run here: one the cloud runs (C2) is not this Mac's to fence or hand over. */
export const macThreads = () => listThreads().filter((t) => !cloudLink(t.id));

type Slot = { input: Input; handle: MacLeadHandle };

/** One lead per process and cloud directory: a reconnect of the cloud client must not end what is fenced. */
const leads = new Map<string, Slot>();

function slotFor(input: Input): Slot {
  const key = input.dir() || macCloudDir();
  const existing = leads.get(key);
  if (existing) {
    existing.input = input;
    return existing;
  }
  const slot = { input } as Slot;
  let lead: MacLead | null = null;
  let turns: ReturnType<typeof leadTurns> | null = null;
  let handback: MacHandback | null = null;
  let starting: Promise<void> | null = null;
  const start = async () => {
    const { getOrchestrator } = await import('../../orchestrator/orchestrator.js');
    const orch = getOrchestrator();
    turns = leadTurns(orch);
    const link = leadLink(() => slot.input.client());
    handback = new MacHandback({
      dir: () => slot.input.dir(),
      request: handbackRequest(() => slot.input.client()),
      configHome: (thread) => slot.input.configHome(thread),
      turnRunning: (path) => chatsIn(listThreads(), path).some((t) => t.status === 'running'),
      audit: (event, data) => console.warn(`[sideboard] ${event}`, JSON.stringify(data)),
      changed: () => slot.input.changed?.(),
      returned: (ids) => slot.input.returned?.(ids),
      released: () => turns?.adopt(),
    });
    lead = new MacLead({
      ...link,
      handback,
      dir: () => slot.input.dir(),
      host: () => readMacCloudState(slot.input.dir()).ownerBound?.entryId ?? null,
      mirrored: () => slot.input.workspaces(),
      ...(slot.input.filesAt ? { filesAt: (id: string) => slot.input.filesAt!(id) } : {}),
      ...(slot.input.idleFilesAt ? { idleFilesAt: (id: string, chats: readonly Thread[]) => slot.input.idleFilesAt!(id, chats) } : {}),
      threads: () => macThreads(),
      turns,
      startWatchdog: (events) => startWatchdog(events),
      changed: () => slot.input.changed?.(),
    });
    orch.on((event) => lead?.onEvent(event));
    lead.start();
  };
  slot.handle = {
    start: () => (starting ??= start()),
    views: () => lead?.views() ?? [],
    stalled: () => lead?.stalled() ?? [],
    keep: (path) => lead?.keep(path) ?? false,
    takeBack: async (path) => lead?.takeBack(path),
    pickup: async (job) => handback?.offer(job),
    recover: async () => handback?.recover(),
    failed: (job, why) => handback?.failed(job, why),
    release: async (path) => handback?.release(path),
    dismiss: async (path) => handback?.dismiss(path),
    typed: (path) => lead?.typed(path),
    sleep: async () => lead?.sleep(),
    wake: async () => lead?.wake(),
    fencing: () => lead?.fencing() ?? false,
    quit: async (reason) => {
      await lead?.quit(reason);
      turns?.flush();
    },
  };
  leads.set(key, slot);
  return slot;
}

/** `input` is read on first use, not now: the cloud agent builds this while it is still being built. */
export function macLead(input: Input): MacLeadHandle {
  let slot: Slot | null = null;
  const at = () => (slot ??= slotFor(input)).handle;
  return {
    start: () => at().start(),
    views: () => at().views(),
    stalled: () => at().stalled(),
    keep: (path) => at().keep(path),
    takeBack: (path) => at().takeBack(path),
    pickup: (job) => at().pickup(job),
    recover: () => at().recover(),
    failed: (job, why) => at().failed(job, why),
    release: (path) => at().release(path),
    dismiss: (path) => at().dismiss(path),
    typed: (path) => at().typed(path),
    sleep: () => at().sleep(),
    wake: () => at().wake(),
    fencing: () => at().fencing(),
    quit: (reason) => at().quit(reason),
  };
}
