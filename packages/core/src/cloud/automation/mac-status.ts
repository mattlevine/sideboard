/**
 * The words under Cloud runs for an approved automation
 * (docs/system/cloud-automations-grant.md): whether this Mac can reach the
 * cloud, and once the cloud holds it, whether it has run there and how.
 */
import type { CloudRunsView } from '../../ipc/cloud-automation-types.js';
import { scheduleGate } from '../../orchestrator/schedule-gate.js';
import type { CloudAutomationState } from './alert-wire.js';

type Said = Pick<CloudRunsView, 'state' | 'status'>;

const unreached = (status: string): Said => ({ state: 'unreached', status });

/**
 * Null: nothing to say about the link. `sent`: the cloud has had it ready to
 * run, so this Mac asks before it fires it (mac-beat.ts).
 */
export function reachStatus(id: string, at: { reachable: boolean; sent: boolean; safeToRunTwice: boolean }): Said | null {
  if (scheduleGate(id)?.waiting?.(id)) {
    return unreached('Waiting on this Mac too. Your cloud has not answered, and this is not ticked safe to run twice, so it has not run here.');
  }
  if (at.reachable) return null;
  if (!at.sent) return unreached('This Mac cannot reach your cloud. It was never ready there, so it runs here as before.');
  return unreached(
    at.safeToRunTwice
      ? 'This Mac cannot reach your cloud. It still runs here, and may run there too.'
      : 'This Mac cannot reach your cloud. Until it can, this may wait here too: it is not ticked safe to run twice.',
  );
}

/** `held`: the cloud's word about the approval and files it holds now; absent until it has given one. */
export function ranStatus(held: CloudAutomationState | undefined): Said {
  const last = held?.last;
  const when = last ? new Date(last.at).toLocaleString() : '';
  if (held?.test === 'failed') {
    const runs = held.earlier ? 'so your cloud still runs the version before' : 'and there is no earlier one to run';
    return { state: 'failed', status: `Last version failed its test run in your cloud, ${runs}.` };
  }
  if (last && !last.ok) return { state: 'failed', status: `Its last cloud run did not succeed, ${when}.${last.error ? ` ${last.error}` : ''}` };
  if (held?.test === 'passed' && last) return { state: 'ready', status: `Ready. Its last cloud run worked, ${when}.` };
  return { state: 'untried', status: last ? 'Sent. These files have not run in your cloud yet.' : 'Sent. Not yet run in your cloud.' };
}
