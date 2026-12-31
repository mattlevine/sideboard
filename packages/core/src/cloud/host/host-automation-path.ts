/**
 * One firing, joined up on the cloud host: the claim asks for the run, the
 * store gives the approved files, the machine is pinned and handed
 * placeholders, and its vendor requests come back through this host, which
 * holds the keys (docs/system/cloud-automations-sandbox.md). Started by the
 * Sprites side (sprites/serve-sprites.ts), only where the host lists
 * `AUTOMATIONS_FEATURE`.
 */
import { automationsListed, promptAutomationsListed, withRefusals } from '../automation/sandbox.js';
import type { AutomationBundle, AutomationOccurrence, AutomationRunResult } from '../automation/types.js';
import { AUTOMATION_TIMES } from '../automation/wire.js';
import { automationSpriteName } from '../sprites/naming.js';
import { onPromptRunEnded, onPromptStateNotKept } from './host-automation-alerts.js';
import { openAutomationRun, provideAutomationKeys, type AutomationUpstream } from './automation-inject.js';
import type { CloudHost } from './cloud-host.js';
import { tellOutcome } from './host-automation-lost.js';
import { pinAutomationMachine } from './host-automation-machines.js';
import type { ResponderSeams } from './host-automation-respond.js';
import { ranBundle } from './host-automation-results.js';
import { AutomationRunRefused, type AutomationSandboxes } from './host-automation-run.js';
import { automationStore } from './host-automation-store.js';
import { runTestedVersion, type Attempt } from './host-automation-version.js';
import { setHostAutomations, type HostPromptAutomations } from './host-automation-wiring.js';
import { hostListsOf } from './host-options.js';
import { startPromptRuns } from './host-prompt-automation-run.js';
import { promptStore } from './host-prompt-automation-store.js';

export type AutomationPathOptions = {
  runner: AutomationSandboxes;
  stack: string;
  /** Where an automation's machine reaches this host's router. */
  link: { host: string; port: number };
  /** Tests: fake vendors. */
  upstream?: AutomationUpstream;
  /** Tests: how long one firing has, test run included. */
  limitMs?: number;
  /** Tests: the responder's model and the vendors of its actions. */
  responder?: ResponderSeams;
  /** Tests: a prompt run's time limit and retry wait. */
  prompts?: { limitMs?: number; retryMs?: number };
};

/** The firing stops itself before its claim runs out, so what stopped it is what gets recorded. */
const STOP_MARGIN_MS = 15_000;
const OVER_LIMIT = 'it ran past the time a run may take';

export function connectAutomationRuns(host: CloudHost, options: AutomationPathOptions): void {
  if (!automationsListed(hostListsOf(host.opts))) return;
  const store = automationStore(host);
  provideAutomationKeys(host, { keys: { keyValue: (id, name) => store.keyValue(id, name) }, ...(options.upstream ? { upstream: options.upstream } : {}) });
  const { send, model } = options.responder ?? {};
  const seams = { ...(send ? { responderSend: send } : {}), ...(model ? { responderModel: model } : {}) };
  const prompts = promptAutomationsListed(hostListsOf(host.opts)) ? promptSeam(host, options) : null;
  setHostAutomations(host, { store, run: (occurrence) => fire(host, options, occurrence), ...(prompts ? { prompts } : {}), ...seams });
}

/** Prompt automations share the claims, the places and the budget; the rest is their own. */
function promptSeam(host: CloudHost, options: AutomationPathOptions): HostPromptAutomations {
  const store = promptStore(host);
  const runs = startPromptRuns(host, options.runner, { ...options.prompts, stateNotKept: (spec, why) => onPromptStateNotKept(host, spec, why) });
  return {
    holds: (id) => runs.holds(id),
    list: () => store.list(),
    run: (occurrence, run) => runs.run(occurrence, run),
    resume: (occurrence, run) => runs.resume(occurrence, run),
    finished: (occurrence, run) => runs.finished(occurrence, run),
    ended: (outcome) => {
      // Asked first: the run is forgotten with its end.
      const said = runs.saidByModel(outcome.run);
      runs.ended(outcome);
      // A lost run is told again until the alerts take it.
      tellOutcome(host, outcome);
      const spec = store.spec(outcome.id);
      if (spec) onPromptRunEnded(host, spec, outcome, said);
    },
    tick: () => runs.tick(),
  };
}

async function fire(host: CloudHost, options: AutomationPathOptions, { id }: AutomationOccurrence): Promise<AutomationRunResult> {
  const store = automationStore(host);
  const { runner } = options;
  // Taken with the bundle: a stop after this, between the test and the run too, ends the firing.
  const since = runner.mark(id);
  const bundle = store.bundle(id);
  if (!bundle) throw new AutomationRunRefused('off', 'this automation is not ready to run in your cloud');
  let over = false;
  const limit = setTimeout(
    () => {
      over = true;
      void runner.stop(id, OVER_LIMIT).catch(() => {});
    },
    options.limitMs ?? AUTOMATION_TIMES.runLimitMs - STOP_MARGIN_MS,
  );
  try {
    const attempt: Attempt = async (run, queries) => {
      // Between a test and the run: the time may be up, or the person may have stopped it.
      if (over) throw new AutomationRunRefused('stopped', OVER_LIMIT);
      if (!store.bundle(id)) throw new AutomationRunRefused('stopped', 'stopped before it ran');
      return attemptRun(host, options, run, queries, since);
    };
    return await runTestedVersion({ store, bundle, attempt, now: host.now });
  } finally {
    clearTimeout(limit);
  }
}

/** One run in the machine, with placeholders for as long as it goes. */
async function attemptRun(host: CloudHost, options: AutomationPathOptions, bundle: AutomationBundle, queries: Parameters<Attempt>[1], since: number) {
  const keys = openAutomationRun(host, { bundle, queries, machineId: automationSpriteName(options.stack, bundle.grant.id) });
  let result: AutomationRunResult;
  try {
    const link = { ...options.link, pin: host.identity.publicKey };
    const held = bundle.grant.keyNames.length > 0;
    result = await options.runner.run(bundle, keys.env, held ? { since, link, prepare: (sprite) => pinAutomationMachine(host, sprite) } : { since });
  } catch (err) {
    keys.close();
    throw err;
  }
  const report = keys.close();
  const refused = withRefusals(result, report.refused);
  // A test run's state is thrown away, so only a real run's is written down.
  if (queries !== 'record') ranBundle(refused, bundle);
  return { result: refused, queries: report.queries };
}
