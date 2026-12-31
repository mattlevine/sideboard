/**
 * {@link MacAutomationBeat} as the desktop runs it
 * (docs/system/cloud-automations-claims.md). Which automations are ready for
 * the cloud is asked, not decided here: until something answers, none is.
 */
import { stopCommandRuns } from '../../orchestrator/command-runner.js';
import { setScheduleGate } from '../../orchestrator/schedule-gate.js';
import { armSchedules } from '../../orchestrator/schedule-runner.js';
import type { CloudClient } from '../client/cloud-client.js';
import { leadLink } from '../lead/mac-lead-wiring.js';
import { macCloudDir, readMacCloudState } from '../mac-state.js';
import { MacAutomationBeat } from './mac-beat.js';
import { AUTOMATIONS_FEATURE, type ClaimedAutomation } from './types.js';
import { parseAutomationReply } from './wire.js';

export type CloudAutomationSource = {
  /** The automations that are ready to run in the cloud, and only those. */
  list(): ClaimedAutomation[];
  /**
   * Set once the prompt runner asks before it fires: the Mac then tells the host
   * so, and only then does the cloud fire prompt automations.
   */
  claimsPrompts?: true;
};

let source: CloudAutomationSource | null = null;

export function setCloudAutomationSource(next: CloudAutomationSource | null): void {
  source = next;
}

export type MacAutomationsHandle = {
  start: () => void;
  sleep: () => Promise<void>;
  wake: () => Promise<void>;
  /** Whether a quit must wait for {@link quit}. */
  active: () => boolean;
  quit: (reason: 'quit' | 'restart') => Promise<void>;
  forgot: () => void;
};

type Slot = { client: () => CloudClient | null; beat: MacAutomationBeat };

/** One per process and cloud directory: a reconnect of the cloud client must not lose a run in progress. */
const beats = new Map<string, Slot>();

function slotFor(client: () => CloudClient | null, dir: () => string): Slot {
  const key = dir() || macCloudDir();
  const existing = beats.get(key);
  if (existing) {
    existing.client = client;
    return existing;
  }
  const slot = { client } as Slot;
  const open = () => {
    const c = slot.client();
    return c?.role ? c : null;
  };
  slot.beat = new MacAutomationBeat({
    dir: () => key,
    grants: () => source?.list() ?? [],
    prompts: () => source?.claimsPrompts === true,
    host: () => readMacCloudState(key).ownerBound?.entryId ?? null,
    session: () => {
      const c = open();
      return c ? { listed: c.hostLists.includes(AUTOMATIONS_FEATURE) } : null;
    },
    request: async (message, replyTypes, timeoutMs) => {
      const c = open();
      if (!c) throw new Error('your cloud host is not connected');
      const reply = await c.request(message, replyTypes, timeoutMs).catch((err: unknown) => {
        // A half-open connection answers nothing and never says it closed: give it up, as the lead beat does.
        if (err instanceof Error && err.message.endsWith('timed out')) c.close();
        throw err;
      });
      return reply.type === 'held' ? 'held' : parseAutomationReply(reply);
    },
    hostGone: () => {
      const c = slot.client();
      return Boolean(c?.isOpen() && !c.hostOnline);
    },
    confirmGone: () => leadLink(() => slot.client()).hostAway(),
    // Both kinds: this arms the command automations' timers too.
    changed: () => armSchedules(),
    stopRuns: () => stopCommandRuns(),
  });
  beats.set(key, slot);
  return slot;
}

/** `client` and `dir` are read on first use: the cloud agent builds this while it is still being built. */
export function macAutomations(client: () => CloudClient | null, dir: () => string): MacAutomationsHandle {
  let slot: Slot | null = null;
  const beat = () => (slot ??= slotFor(client, dir)).beat;
  return {
    // The gate is in place before this returns, so a catch-up at launch already asks.
    start: () => {
      setScheduleGate(beat());
      beat().start();
      // One armed before the gate was here got no timer (schedule-gated.ts `heldForCloud`).
      armSchedules();
    },
    sleep: () => beat().sleep(),
    wake: () => beat().wake(),
    active: () => beat().active(),
    quit: (reason) => beat().quit(reason),
    forgot: () => beat().forgot(),
  };
}
