/**
 * F17: an action on an alert the Mac has already taken
 * (docs/system/cloud-automations-alerts.md). No report follows it when the
 * response was stopped, or the person approved or undid one later. A real
 * relay, cloud host and owner Mac. Made-up words only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { listCommandReports } from '../../store/command-reports.js';
import { alertsOf, onRunEnded } from '../host/host-automation-alerts.js';
import { automationStore } from '../host/host-automation-store.js';
import { automationMac } from '../testing/automation-mac.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import type { AutomationRunResult } from './types.js';

const finding: AutomationRunResult = {
  attempts: [{ status: 'ok', output: 'FOUND something\n' }],
  notifications: [],
  quiet: false,
  counted: true,
  refused: [],
  state: null,
};

describe('F17: an action with no report after it', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
  });

  it('reaches Needs you, and each change to it once', async () => {
    stack = await startCloudStack();
    await stack.startHost({
      pushTimes: { tickMs: 10, retryMs: 100 },
      lead: { leadTickMs: 20, automations: { store: { list: () => [] }, run: async () => finding, alertTimes: { checkMs: 0 } } },
    });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac } = await approveAsOwner(stack);
    const env = automationMac(() => mac, { realAlerts: true });
    closers.push(() => mac.close(), () => env.close());
    env.tap(mac);
    await env.automations.pass();
    await env.approve();
    const grant = automationStore(stack.host).list()[0]!;
    const id = onRunEnded(stack.host, { grant, occurrence: { id: grant.id, due: 1 }, result: finding })!;
    /** What waits in Needs you once the Mac has looked, oldest first. */
    const look = async () => {
      await env.automations.alerts.delivered(env.id);
      return listCommandReports(env.id).map((r) => `${r.reason}\n${r.text}`).reverse();
    };
    expect(await look()).toHaveLength(1);

    const record = { id: 'late-1', action: 'block', value: 'stand-in-address', reason: 'x', at: Date.now(), state: 'done' as const, detail: null, canUndo: true };
    alertsOf(stack.host).record(id, record);
    const added = await look();
    expect(added).toHaveLength(2);
    expect(added[1]).toContain('block stand-in-address: done');
    expect(added[1]).toContain('To undo, open Needs you on your phone.');
    // Only what is new: the output was shown already.
    expect(added[1]).not.toContain('FOUND something');
    expect(await look()).toHaveLength(2);

    // Undone from the phone, say: still no report.
    alertsOf(stack.host).record(null, { ...record, state: 'undone', canUndo: false });
    await look();
    const undone = await look();
    expect(undone).toHaveLength(3);
    expect(undone[2]).toContain('block stand-in-address: undone');
    expect(undone[2]).not.toContain('on your phone');

    // One waiting says where to answer it: this Mac has no Approve.
    alertsOf(stack.host).record(id, { ...record, id: 'late-2', state: 'asking', canUndo: false });
    await look();
    expect((await look())[3]).toContain('There is no Approve on this Mac.');
  });
});
