/**
 * The end of a run, and of one that never ran, on the cloud host
 * (docs/system/cloud-automations-run.md). In this order, across retries and
 * restarts: what ended is written down, encrypted; a cloud run's alert is
 * stored (host-automation-alerts.ts) and `onRunEnded` is told; and only once
 * both have succeeded is its state kept. State saved first would let the Mac
 * take it as reported when no alert exists. `onRunEnded` is called here and
 * nowhere else. A cloud run that was not quiet is then owed the responder's
 * call (host-automation-respond.ts), which nothing here waits for.
 */
import type { AutomationBundle, AutomationGrant, AutomationOccurrence, AutomationRunResult } from '../automation/types.js';
import type { AutomationRunEnd } from '../automation/wire.js';
import type { CloudHost } from './cloud-host.js';
import { onRunEnded } from './host-automation-alerts.js';
import { oweResponse } from './host-automation-respond.js';
import type { AutomationOutcome } from './host-automation-lead.js';
import { automationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';

export type AutomationRunEnded = {
  grant: AutomationGrant;
  /** `due` is the time it was due; for a run made by hand, the time it ended. */
  occurrence: AutomationOccurrence;
  /** Null when there is none: it never ran, or nobody can say what it did. */
  result: AutomationRunResult | null;
  /** Why it did not count, or why a counted cloud run's state is not kept. Null when there is nothing to say. */
  reason: string | null;
  by: 'mac' | 'cloud';
  outcome: AutomationRunEnd;
};

/** `told`: `onRunEnded` has it. `ran`: what the cloud run was given, until the state store has heard of it. */
type Kept = { run: string; ended: AutomationRunEnded; told?: true; ran?: AutomationBundle };

const FOLDER = 'r';
/** Runs already told, so hearing of one again after a restart tells nothing. */
const TOLD = `${FOLDER}/told`;
const TOLD_KEPT = 100;

/** The bundle each cloud run's result came from, until the run is written down. */
const bundles = new WeakMap<AutomationRunResult, AutomationBundle>();

export function ranBundle(result: AutomationRunResult, bundle: AutomationBundle): void {
  bundles.set(result, bundle);
}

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
  const ran = outcome.by === 'cloud' && outcome.result ? bundles.get(outcome.result) : undefined;
  // Asked now, so the reason is on the record from its first telling.
  if (ran && outcome.outcome === 'counted') {
    const problem = store.stateProblem(ran.grant, outcome.result!.state);
    if (problem) stateNotKept(host, ended, outcome.run, problem);
  }
  // A newer counted run is the one whose state can still be kept: older ones let go of their files.
  if (ran && outcome.outcome === 'counted') dropOlderState(host, outcome.id);
  const kept: Kept = { run: outcome.run, ended, ...(ran ? { ran } : {}) };
  try {
    store.setNote(noteName(outcome.run), kept);
  } catch (err) {
    if (!ran) throw err;
    // No room for the files: the record matters more, and the next run repeats from the older state.
    stateNotKept(host, ended, outcome.run, (err as Error).message);
    store.setNote(noteName(outcome.run), { run: outcome.run, ended } satisfies Kept);
  }
  // After the claim that ended it is on disk too.
  queueMicrotask(() => void tellRunEnds(host).catch(said(host)));
}

const said = (host: CloudHost) => (err: unknown) => host.say(`automation run ends: ${err instanceof Error ? err.message : String(err)}`);

function stateNotKept(host: CloudHost, ended: AutomationRunEnded, run: string, problem: string): void {
  host.audit('automation-state-not-kept', { automation: ended.grant.id, run, error: problem.slice(0, 120) });
  ended.reason = `its state was not kept, so the next run starts from the one before: ${problem}`.slice(0, 300);
}

function dropOlderState(host: CloudHost, id: string): void {
  const store = automationStore(host);
  for (const name of store.noteNames(FOLDER)) {
    if (name === TOLD) continue;
    const kept = store.note<Kept>(name);
    if (!kept?.ran || kept.ended.grant.id !== id) continue;
    delete kept.ran;
    store.setNote(name, kept);
  }
}

const telling = new WeakSet<CloudHost>();

/**
 * Tell what has not been told, then keep its state. One that fails at either is
 * kept and tried again at the next tick, and after a restart.
 */
export async function tellRunEnds(host: CloudHost): Promise<void> {
  if (telling.has(host) || host.locked || host.store.stopped) return;
  telling.add(host);
  try {
    const store = automationStore(host);
    for (const name of store.noteNames(FOLDER)) {
      if (name === TOLD) continue;
      try {
        await tellOne(host, name);
      } catch (err) {
        host.say(`an automation's run end was not told: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    telling.delete(host);
  }
}

async function tellOne(host: CloudHost, name: string): Promise<void> {
  const store = automationStore(host);
  let kept = store.note<Kept>(name);
  if (!kept) return;
  if (!kept.told) {
    // The Mac alerts for its own runs; the cloud's history and alerts are of its own.
    if (kept.ended.by === 'cloud') {
      const alertId = onRunEnded(host, kept.ended);
      const { result, grant } = kept.ended;
      if (alertId && result && !result.quiet) oweResponse(host, { run: kept.run, alertId, automationId: grant.id, result });
    }
    await host.opts.onRunEnded?.(kept.ended);
    if (host.locked || host.store.stopped) return;
    // Read again: a newer run may have taken this one's files while it was being told.
    kept = store.note<Kept>(name);
    if (!kept) return;
    kept.told = true;
    store.setNote(name, kept);
  }
  if (kept.ran && kept.ended.result) {
    const problem = store.keepRun(kept.ran, { counted: kept.ended.outcome === 'counted', state: kept.ended.result.state });
    // A reason the record does not have yet: it is told again with it.
    if (problem && !kept.ended.reason) {
      stateNotKept(host, kept.ended, kept.run, problem);
      delete kept.told;
      delete kept.ran;
      store.setNote(name, kept);
      return;
    }
  }
  store.setNote(TOLD, [...(store.note<string[]>(TOLD) ?? []), kept.run].slice(-TOLD_KEPT));
  store.setNote(name, null);
}
