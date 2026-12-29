/**
 * The automations this Mac claims before it fires them
 * (docs/system/cloud-automations-claims.md): the ones the cloud host said it
 * can run, from this Mac's own record, so the list is the same with the host
 * out of reach. One turned off or deleted here is left out; one whose stop the
 * host has not heard stays in, since the host may still fire it.
 */
import { listCommandAutomations } from '../../store/command-automations.js';
import { readCloudRuns } from '../../store/schedule-cloud.js';
import { parseGrant } from './grant.js';
import type { CloudAutomationSource } from './mac-wiring.js';
import { zonedGrant } from './schedule-zone.js';

export const recordedCloudAutomations: CloudAutomationSource = {
  list() {
    const file = readCloudRuns();
    if (!file.supportedHost) return [];
    const on = new Set(listCommandAutomations().flatMap((row) => (row.enabled ? [row.id] : [])));
    return file.rows.flatMap((record) => {
      const grant = record.hostGrant && on.has(record.id) ? parseGrant(record.hostGrant) : null;
      return grant && grant.id === record.id ? [zonedGrant(grant)] : [];
    });
  },
};
