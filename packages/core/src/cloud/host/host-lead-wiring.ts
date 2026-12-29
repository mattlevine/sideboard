import type { AppMessage } from '../channel.js';
import type { HandbackCommand } from '../handback-wire.js';
import { LEAD_TIMES, type LeadCommand } from '../lead/wire.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { tickAutomations } from './host-automation-wiring.js';
import { handleHandback } from './host-handback.js';
import { HostLead, type LeadFile } from './host-lead.js';
import { hostTakeover } from './host-takeover.js';

/** The lease's place in the cloud host: its store, its clock and its messages (§25.3, F11). */

const leads = new WeakMap<CloudHost, HostLead>();

export function leadOf(host: CloudHost): HostLead {
  let lead = leads.get(host);
  if (!lead) {
    lead = new HostLead({
      load: () => host.store.leadFile<LeadFile>(),
      save: (file) => host.store.saveLeadFile(file),
      takeover: host.opts.leadTakeover ?? hostTakeover(host),
      times: host.opts.leadTimes ?? LEAD_TIMES,
      now: host.now,
      audit: (event, data) => host.audit(event, data),
    });
    leads.set(host, lead);
  }
  return lead;
}

/** A tick longer than this many intervals was a machine suspended or a loop stalled: it counts as this much. */
const MAX_TICKS = 2;

export function startLeadClock(host: CloudHost): void {
  const every = host.opts.leadTickMs ?? 1000;
  let last = performance.now();
  const timer = setInterval(() => {
    if (host.store.stopped) return clearInterval(timer);
    const now = performance.now();
    const elapsed = Math.min(now - last, every * MAX_TICKS);
    last = now;
    try {
      leadOf(host).tick(elapsed, host.hostState === 'serving' && host.relayLive());
    } catch (err) {
      host.say(`lead clock: ${err instanceof Error ? err.message : String(err)}`);
    }
    tickAutomations(host, elapsed);
  }, every);
  timer.unref?.();
}

export function handleLeadOp(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void | Promise<void> {
  // Only the owner Mac leads anything.
  if (row.client !== host.state.owner) {
    host.audit('op-refused', { op: message.type, client: row.client, reason: 'only the owner Mac leads a workspace' });
    host.reply(channel, { type: 'error', op: message.type, message: 'only the owner Mac leads a workspace' });
    return;
  }
  if (message.type !== 'lead-beat' && message.type !== 'lead-stopped') return handleHandback(host, channel, message as unknown as HandbackCommand);
  const rows = leadOf(host).hear(message as unknown as LeadCommand);
  if (!rows) return host.reply(channel, { type: 'error', op: message.type, message: 'bad lead message' });
  host.reply(channel, { type: 'lead-state', rid: String(message.rid ?? '').slice(0, 128), workspaces: rows });
}
