/** F17 slice 5 over the real relay and cloud host: what is listed, who may speak, and a claim end to end. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scheduleGate, setScheduleGate } from '../../orchestrator/schedule-gate.js';
import type { AutomationOutcome } from '../host/host-automation-lead.js';
import { updateMacCloudState } from '../mac-state.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { addPhone, approveAsOwner } from '../testing/flows.js';
import { macAutomations, setCloudAutomationSource, type MacAutomationsHandle } from './mac-wiring.js';
import type { AutomationGrant, AutomationOccurrence } from './types.js';
import { automationReplyType } from './wire.js';

let stack: CloudStack;
let dir: string;
let mac: MacAutomationsHandle | null = null;

beforeEach(async () => {
  stack = await startCloudStack();
  dir = mkdtempSync(join(tmpdir(), 'sb-automation-wire-'));
});

afterEach(async () => {
  await mac?.quit('quit');
  mac = null;
  setScheduleGate(null);
  setCloudAutomationSource(null);
  await stack.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('F17: automations over the cloud channel', { timeout: 30_000 }, () => {
  it('lists the feature, as a release does, to an app that just connected', async () => {
    const { mac: client } = await approveAsOwner(stack);
    expect(client.hostLists).toEqual(['automations', 'prompt-automations']);
  });

  it('shows an app nothing on a host from before the feature', async () => {
    await stack.startHost({ lists: [] });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac: client } = await approveAsOwner(stack);
    expect(client.hostLists).toEqual([]);
    await expect(client.request({ type: 'automation-list' }, ['automation-rows'])).rejects.toThrow(/unknown operation/);
  });

  it('grants the Mac a claim, records its run, and fires in the cloud once the Mac quits', async () => {
    const runs: AutomationOccurrence[] = [];
    const ended: AutomationOutcome[] = [];
    const once = (id: string) => ({ id, when: { kind: 'once', at: new Date().toISOString() }, safeToRunTwice: false }) as AutomationGrant;
    const grant = once('automation');
    const grants = [grant, once('left')];
    await stack.startHost({
      lead: {
        leadTickMs: 50,
        automations: {
          store: { list: () => grants },
          run: async (occurrence) => {
            runs.push(occurrence);
            return { attempts: [], notifications: [], quiet: true, counted: true, refused: [], state: null };
          },
          ended: (outcome) => ended.push(outcome),
        },
      },
    });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac: client } = await approveAsOwner(stack);
    expect(client.hostLists).toEqual(['automations', 'prompt-automations']);

    updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'entry', relayAckAt: 1 } }), dir);
    setCloudAutomationSource({ list: () => grants });
    mac = macAutomations(() => client, () => dir);
    mac.start();
    // The gate closes once a tick has seen the host's list.
    await until(() => scheduleGate(grant.id) !== null, 5000, 'the gate');
    const answer = await scheduleGate(grant.id)!.claim(grant.id, { manual: false });
    expect(answer.run).toBeDefined();
    answer.run!.done(true);
    await until(() => ended.length === 1, 5000, 'the Mac run reported');
    expect(ended[0]).toMatchObject({ id: 'automation', by: 'mac', outcome: 'counted' });
    // The Mac is heard: the one it has not claimed is its to fire.
    expect(runs).toEqual([]);

    const phone = await addPhone(stack, client);
    await expect(phone.request({ type: 'automation-beat', boot: 'phone', seq: 1, runs: [] }, [automationReplyType('phone', 1)])).rejects.toThrow('only the owner Mac');

    await mac.quit('quit');
    await until(() => ended.length === 2, 5000, 'the cloud run ended');
    expect(runs.map((r) => r.id)).toEqual(['left']);
    expect(ended[1]).toMatchObject({ id: 'left', by: 'cloud', outcome: 'counted' });
  });
});
