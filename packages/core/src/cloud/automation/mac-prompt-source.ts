/**
 * The prompt automations this Mac claims before it fires them
 * (docs/system/cloud-automations-prompts.md): the specs the cloud host said
 * are ready, from this Mac's own record, as for command automations.
 */
import { readCloudRuns } from '../../store/schedule-cloud.js';
import { putPromptCloudRecord, readPromptCloudRecords } from '../../store/schedule-prompt-cloud.js';
import { listSchedules } from '../../store/schedules.js';
import { claimedPrompt, parsePromptSpec, promptSpecHash } from './prompt-spec.js';
import type { HostPromptRow } from './prompt-types.js';
import { zonedWhen } from './schedule-zone.js';
import type { ClaimedAutomation } from './types.js';

/**
 * Writes down which spec the host can run for each, from every row it listed
 * just now. A host that lists no prompt automations gives none. One in `keep`
 * may be running there though its row does not say so yet, and is left as it is.
 */
export function rememberPromptRows(rows: readonly HostPromptRow[], keep: ReadonlySet<string> = new Set()): void {
  for (const record of readPromptCloudRecords()) {
    if (keep.has(record.id)) continue;
    const held = rows.find((row) => row.id === record.id);
    const can = held?.ready && !held.paused ? held.specHash : null;
    const spec = [record.approval?.spec, record.hostSpec].find((s) => s && can && promptSpecHash(s) === can) ?? null;
    if (JSON.stringify(spec) !== JSON.stringify(record.hostSpec ?? null)) putPromptCloudRecord({ ...record, hostSpec: spec });
  }
}

export function recordedPromptAutomations(): ClaimedAutomation[] {
  const records = readPromptCloudRecords();
  if (!records.length || !readCloudRuns().supportedHost) return [];
  const on = new Set(listSchedules().flatMap((task) => (task.enabled ? [task.id] : [])));
  return records.flatMap((record) => {
    const spec = record.hostSpec && on.has(record.id) ? parsePromptSpec(record.hostSpec) : null;
    return spec && spec.id === record.id ? [claimedPrompt({ id: spec.id, when: zonedWhen(spec.when) })] : [];
  });
}
