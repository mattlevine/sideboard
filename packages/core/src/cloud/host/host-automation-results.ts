/**
 * The end of a run, and of one that never ran, on the cloud host
 * (docs/system/cloud-automations-claims.md). What ended is written down,
 * encrypted, before the state is kept and before anyone is told, so a host that
 * restarts in between tells it after. `onRunEnded` is called here and nowhere
 * else.
 */
import type { AutomationGrant, AutomationOccurrence, AutomationRunResult } from '../automation/types.js';
import type { AutomationRunEnd } from '../automation/wire.js';
import type { CloudHost } from './cloud-host.js';
import type { AutomationOutcome } from './host-automation-lead.js';
import { automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';

export type AutomationRunEnded = {
  grant: AutomationGrant;
  /** `due` is the time it was due; for a run made by hand, the time it ended. */
  occurrence: AutomationOccurrence;
  /** Null when there is none: it never ran, or nobody can say what it did. */
  result: AutomationRunResult | null;
  /** Why it did not count. Null for a counted run. */
  reason: string | null;
  by: 'mac' | 'cloud';
  outcome: AutomationRunEnd;
};

type Kept = { run: string; ended: AutomationRunEnded; stateKept?: true };

const FOLDER = 'r';
/** Runs already told, so hearing of one again after a restart tells nothing. */
const TOLD = `${FOLDER}/told`;
const TOLD_KEPT = 100;

function reasonFor(outcome: AutomationOutcome): string | null {
  if (outcome.outcome === 'counted') return null;
  if (outcome.reason) return outcome.reason;
  if (outcome.alert || outcome.outcome === 'unknown') return 'whether it ran is not known';
  const refused = outcome.result?.refused[0];
  if (refused) return `the cloud host refused a request: ${refused}`.slice(0, 300);
  const last = outcome.result?.attempts.at(-1);
  return last ? `the command ${last.status === 'ok' ? 'did not count' : `ended ${last.status}`}` : 'the run failed';
}

const noteName = (run: string) => `${FOLDER}/${hashName(run)}`;

/** A run ended: keep it, then its state, then tell. */
export function keepRunEnd(host: CloudHost, outcome: AutomationOutcome, approved: () => AutomationGrant[] = () => []): void {
  const store = automationStore(host);
  if (host.locked || store.note<Kept>(noteName(outcome.run)) || (store.note<string[]>(TOLD) ?? []).includes(outcome.run)) return;
  const grant = store.grant(outcome.id) ?? approved().find((g) => g.id === outcome.id);
  // Deleted since: there is nothing to say about it, and nowhere to put its state.
  if (!grant) return;
  const ended: AutomationRunEnded = {
    grant,
    occurrence: { id: outcome.id, due: outcome.due ?? host.now() },
    result: outcome.result ?? null,
    reason: reasonFor(outcome),
    by: outcome.by,
    outcome: outcome.outcome,
  };
  store.setNote(noteName(outcome.run), { run: outcome.run, ended } satisfies Kept);
  keepState(host, { run: outcome.run, ended });
  // After the claim that ended it is on disk too.
  queueMicrotask(() => void tellRunEnds(host));
}

/**
 * A counted cloud run's state, for the next run to start from. Once: a newer
 * run's state must not give way to an older one still waiting to be told.
 */
function keepState(host: CloudHost, kept: Kept): void {
  const { run, ended } = kept;
  if (kept.stateKept || ended.by !== 'cloud' || ended.outcome !== 'counted' || !ended.result?.state) return;
  const store = automationStore(host);
  try {
    store.putState(ended.grant.id, ended.result.state);
  } catch (err) {
    // Approved again with other files, or removed: the run's state is not this approval's.
    host.audit('automation-state-not-kept', { automation: ended.grant.id, run, error: (err instanceof Error ? err.name : 'error').slice(0, 60) });
  }
  store.setNote(noteName(run), { ...kept, stateKept: true } satisfies Kept);
}

const telling = new WeakSet<CloudHost>();
const resumed = new WeakSet<CloudHost>();

/** State a restart left unkept. Once per process, before its first run. */
export function resumeRunEnds(host: CloudHost): void {
  if (resumed.has(host) || host.locked) return;
  resumed.add(host);
  const store = automationStore(host);
  for (const name of store.noteNames(FOLDER)) {
    if (name === TOLD) continue;
    const kept = store.note<Kept>(name);
    if (kept) keepState(host, kept);
  }
}

/** Tell what has not been told. One that cannot be told is kept, and tried again at the next tick. */
export async function tellRunEnds(host: CloudHost): Promise<void> {
  if (telling.has(host) || host.locked || host.store.stopped) return;
  telling.add(host);
  try {
    const store = automationStore(host);
    for (const name of store.noteNames(FOLDER)) {
      if (name === TOLD) continue;
      const kept = store.note<Kept>(name);
      if (!kept) continue;
      try {
        await host.opts.onRunEnded?.(kept.ended);
      } catch (err) {
        host.say(`an automation's run end was not told: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (host.locked || host.store.stopped) return;
      store.setNote(TOLD, [...(store.note<string[]>(TOLD) ?? []), kept.run].slice(-TOLD_KEPT));
      store.setNote(name, null);
    }
  } finally {
    telling.delete(host);
  }
}
