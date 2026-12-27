import { appendMessage, listThreads } from '../../store/thread-store.js';
import type { Thread } from '../../types/thread.js';
import type { CloudClient } from '../client/cloud-client.js';
import { cloudLink } from '../cloud-led.js';
import { macCloudDir, readMacCloudState } from '../mac-state.js';
import type { MirroredWorkspace } from './eligibility.js';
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

type Orch = {
  sendHost(): { activeTurns: { has(id: string): boolean }; startingTurns: { has(id: string): boolean } };
  stop(id: string, opts: { clearQueue: boolean; notifyParent: boolean }): unknown;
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
    stop: (id) => {
      if (own({ id })) ending.add(id);
      orch.stop(id, { clearQueue: false, notifyParent: false });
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
  keep: (path: string) => boolean;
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
  let starting: Promise<void> | null = null;
  const start = async () => {
    const { getOrchestrator } = await import('../../orchestrator/orchestrator.js');
    const orch = getOrchestrator();
    turns = leadTurns(orch);
    const link = leadLink(() => slot.input.client());
    lead = new MacLead({
      ...link,
      dir: () => slot.input.dir(),
      host: () => readMacCloudState(slot.input.dir()).ownerBound?.entryId ?? null,
      mirrored: () => slot.input.workspaces(),
      ...(slot.input.filesAt ? { filesAt: (id: string) => slot.input.filesAt!(id) } : {}),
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
    keep: (path) => lead?.keep(path) ?? false,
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
    keep: (path) => at().keep(path),
    typed: (path) => at().typed(path),
    sleep: () => at().sleep(),
    wake: () => at().wake(),
    fencing: () => at().fencing(),
    quit: (reason) => at().quit(reason),
  };
}
