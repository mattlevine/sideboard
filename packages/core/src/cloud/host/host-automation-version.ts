/**
 * Which version of an automation's source files runs in the cloud
 * (docs/system/cloud-automations-keys.md). A version the host has not run is
 * first tested: one run whose state is thrown away, which records the queries
 * the version sends. A real run may send those and no others. A version that
 * fails its test, or that passes and then has every real run refused, leaves
 * the last good one running.
 */
import { grantHash } from '../automation/grant.js';
import type { AutomationBundle, AutomationFile, AutomationGrant, AutomationQuery, AutomationRunResult } from '../automation/types.js';
import type { HostAutomationStore } from './host-automation-store.js';
import { hashName } from './host-mirror-store.js';

/** A version that failed its test is tried again this long after, while there is another to run. */
export const RETRY_FAILED_MS = 60 * 60_000;
/** Real runs in a row with a refused request before the version before is taken back. */
export const REFUSED_BEFORE_FALLBACK = 3;

export type Tested = { version: string; files: AutomationFile[]; queries: AutomationQuery[] };

type Versions = {
  /** The approval these were tested under: a change to it, limits included, starts again. */
  grant: string;
  current?: Tested;
  previous?: Tested;
  refused: number;
  failed?: { version: string; at: number };
};

/** One run in the cloud. `record` is a test: it answers with what the version asked. */
export type Attempt = (bundle: AutomationBundle, queries: AutomationQuery[] | 'record') => Promise<{ result: AutomationRunResult; queries: AutomationQuery[] }>;

const testedNote = (id: string) => `a/${hashName(id)}/tested`;

/** For alerts: the version real runs use under this approval, and one that did not work and is not running. */
export function testedVersions(store: HostAutomationStore, grant: AutomationGrant): { current?: Tested; failed?: string } {
  const held = store.note<Versions>(testedNote(grant.id));
  if (held?.grant !== grantHash(grant)) return {};
  return { ...(held.current ? { current: held.current } : {}), ...(held.failed ? { failed: held.failed.version } : {}) };
}

const NO_EARLIER = 'This version did not pass its test run in your cloud, and there is no earlier one to run.';

export async function runTestedVersion(input: { store: HostAutomationStore; bundle: AutomationBundle; attempt: Attempt; now: () => number }): Promise<AutomationRunResult> {
  const { store, bundle, attempt, now } = input;
  const { id } = bundle.grant;
  const approval = grantHash(bundle.grant);
  const name = testedNote(id);
  const held = store.note<Versions>(name);
  let versions: Versions = held?.grant === approval ? held : { grant: approval, refused: 0 };
  // Only for the approval it was found under: one removed or replaced meanwhile keeps nothing of this run's.
  const keep = () => {
    const current = store.grant(id);
    if (!current || grantHash(current) !== approval) return;
    try {
      store.setNote(name, versions);
    } catch {
      // No room: the version is tested again next time.
    }
  };

  let use = versions.current;
  const failedLately = versions.failed?.version === bundle.version && now() - versions.failed.at < RETRY_FAILED_MS;
  if (use?.version !== bundle.version && !(use && failedLately)) {
    const test = await attempt(bundle, 'record');
    if (test.result.counted && test.result.refused.length === 0) {
      use = { version: bundle.version, files: bundle.files.filter((f) => f.role === 'source'), queries: test.queries };
      versions = { grant: approval, current: use, ...(versions.current ? { previous: versions.current } : {}), refused: 0 };
      keep();
    } else {
      versions = { ...versions, failed: { version: bundle.version, at: now() } };
      keep();
      if (!use) {
        const attempts = test.result.attempts.map((a, i) => (i === test.result.attempts.length - 1 ? { ...a, output: `${a.output}${a.output && !a.output.endsWith('\n') ? '\n' : ''}${NO_EARLIER}` } : a));
        return { ...test.result, attempts, counted: false, quiet: false, state: null };
      }
    }
  }

  const tested = use!;
  const state = bundle.files.filter((f) => f.role === 'state');
  const real = await attempt({ grant: bundle.grant, version: tested.version, files: [...tested.files, ...state] }, tested.queries);
  if (real.result.refused.length > 0) {
    versions = { ...versions, refused: versions.refused + 1 };
    if (versions.refused >= REFUSED_BEFORE_FALLBACK && versions.previous) {
      versions = { grant: approval, current: versions.previous, refused: 0, failed: { version: tested.version, at: now() } };
    }
    keep();
  } else if (real.result.counted && versions.refused > 0) {
    versions = { ...versions, refused: 0 };
    keep();
  }
  return real.result;
}
