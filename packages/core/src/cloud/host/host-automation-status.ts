/**
 * How each automation is doing in the cloud, for the owner Mac's status lines
 * (docs/system/cloud-automations-grant.md): whether the version held has run,
 * how the last run went, and whether the model key was refused. It goes with
 * the alert list, which the Mac reads every few seconds.
 */
import type { CloudAutomationState } from '../automation/alert-wire.js';
import { grantHash } from '../automation/grant.js';
import { promptSpecHash } from '../automation/prompt-spec.js';
import type { CloudHost } from './cloud-host.js';
import type { RunRecord } from './host-alert-store.js';
import { automationStore, type WatchedAutomation } from './host-automation-store.js';
import { testedVersions } from './host-automation-version.js';
import { hashName } from './host-mirror-store.js';
import { promptStore } from './host-prompt-automation-store.js';
import { responderSetups } from './host-responder-store.js';

const keyNote = (id: string) => `a/${hashName(id)}/key-refused`;

/** The responder approval a refused model key belongs to; null once the model has answered. */
export function noteModelKey(host: CloudHost, id: string, refusedUnder: number | null): void {
  const store = automationStore(host);
  if (!store.grant(id)) return;
  try {
    if (refusedUnder !== null || store.note(keyNote(id)) !== null) store.setNote(keyNote(id), refusedUnder);
  } catch {
    // No room: the alert still says why there was no response.
  }
}

/** A prompt automation has no files to have versions or tests of. `runs`: newest first. */
export function promptStates(host: CloudHost, runs: readonly RunRecord[]): CloudAutomationState[] {
  return promptStore(host)
    .watched()
    .map(({ spec }) => {
      const approved = promptSpecHash(spec);
      const last = runs.find((r) => r.automationId === spec.id && r.approved === approved);
      return { automationId: spec.id, grantHash: approved, version: null, test: 'none', earlier: false, last: last ? { at: last.at, ok: last.ok, error: last.error } : null };
    });
}

/** `runs`: newest first. */
export function cloudStates(host: CloudHost, watched: readonly WatchedAutomation[], runs: readonly RunRecord[]): CloudAutomationState[] {
  const store = automationStore(host);
  const setups = responderSetups(host.store);
  return watched.map(({ grant, version }) => {
    const approved = grantHash(grant);
    const { current, failed } = testedVersions(store, grant);
    const test = version !== null && failed === version ? 'failed' : version !== null && current?.version === version ? 'passed' : 'none';
    const last = runs.find((r) => r.automationId === grant.id && r.approved === approved);
    const refused = store.note<number>(keyNote(grant.id));
    return {
      automationId: grant.id,
      grantHash: approved,
      version,
      test,
      earlier: current !== undefined && current.version !== version,
      last: last ? { at: last.at, ok: last.ok, error: last.error } : null,
      ...(refused !== null && refused === setups[grant.id]?.at ? { keyRefused: refused } : {}),
    };
  });
}
