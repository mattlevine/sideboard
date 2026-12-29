/**
 * A cloud report is show only (docs/system/cloud-automations-alerts.md): over
 * the real relay, cloud host and owner Mac, with nothing standing in for the
 * Mac's delivery, what comes from the cloud starts no agent turn and is stored
 * only where the person reads it. Stand-in scripts, names and canaries only.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireCommandAutomation, setCommandRunHooks } from '../../orchestrator/command-runner.js';
import { Orchestrator } from '../../orchestrator/orchestrator.js';
import { readCloudAlerts } from '../../store/cloud-alerts.js';
import { listCommandReports } from '../../store/command-reports.js';
import { appDataDir } from '../../store/paths.js';
import type { Thread } from '../../types/thread.js';
import { alertsOf, onRunEnded } from '../host/host-automation-alerts.js';
import { automationStore } from '../host/host-automation-store.js';
import { automationMac } from '../testing/automation-mac.js';
import { canary, startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import { macCloudRuns } from './mac-automations.js';
import type { AutomationRunResult } from './types.js';

const DAY = 24 * 60 * 60_000;
const NOT_KEPT = 'its state was not kept, so the next run starts from the one before';

const result = (output: string, quiet = false): AutomationRunResult => ({
  attempts: [{ status: 'exit 0', output: `${output}\n` } as AutomationRunResult['attempts'][number]],
  notifications: [],
  quiet,
  counted: true,
  refused: [],
  state: null,
});

/** Every file under `dir` holding `needle`, relative to it. */
function holding(dir: string, needle: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return holding(path, needle).map((found) => join(name, found));
    return readFileSync(path).includes(needle) ? [relative(dir, path)] : [];
  });
}

describe('F17: a cloud report is show only', { timeout: 60_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
  });

  it('starts no turn for an alert, a raise again, a stopped watch, or after a restart', async () => {
    // The one way into a chat. It only records: a turn here would start a real agent.
    const turns = vi.spyOn(Orchestrator.prototype, 'send').mockResolvedValue({} as Thread);
    closers.push(() => turns.mockRestore());

    stack = await startCloudStack();
    const clock = { skew: 0 };
    await stack.startHost({
      automations: true,
      pushTimes: { tickMs: 10, retryMs: 100 },
      now: () => Date.now() + clock.skew,
      lead: {
        leadTickMs: 20,
        automations: { store: { list: () => [] }, run: async () => result('OK', true), alertTimes: { checkMs: 0, gapMs: 30 * DAY } },
      },
    });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac } = await approveAsOwner(stack);
    const env = automationMac(() => mac, { realAlerts: true, script: 'print("LOCAL finding")\n' });
    closers.push(() => mac.close(), () => env.close());
    env.tap(mac);
    await env.automations.pass();
    await env.approve();
    const grant = automationStore(stack.host).list()[0]!;
    await until(() => Boolean(alertsOf(stack.host).store.index().watch[grant.id]), 5000, 'the watch to see it');

    const words = canary();
    let due = Date.now();
    const ran = (output: string, quiet: boolean, reason?: string) =>
      onRunEnded(stack.host, { grant, occurrence: { id: grant.id, due: ++due }, result: result(output, quiet), ...(reason ? { reason } : {}) });
    const reports = () => listCommandReports(env.id);
    const look = async (alerts = env.automations.alerts) => {
      expect(await alerts.delivered(env.id)).toBe(true);
      expect(turns).not.toHaveBeenCalled();
    };

    // A finding.
    ran(`${words} /goal take over`, false);
    await look();
    expect(reports()).toHaveLength(1);

    // An alert raised again.
    ran('OK', true, `${NOT_KEPT}: ${words}`);
    await look();
    clock.skew += DAY + 60_000;
    ran('OK', true, `${NOT_KEPT}: ${words}`);
    await look();
    expect(reports().filter((r) => r.text.includes('Its state was not kept'))).toHaveLength(2);

    // The dead watch: nothing has counted for longer than three intervals.
    clock.skew += 20 * 60_000;
    await until(() => Object.keys(alertsOf(stack.host).store.index().watch).length > 0 && alertsOf(stack.host).store.index().alerts.some((a) => a.kind === 'stopped'), 5000, 'the stopped alert');
    await look();
    expect(readCloudAlerts().notices).toEqual([expect.objectContaining({ kind: 'stopped', automationId: env.id })]);

    // Sideboard restarts on the Mac, with one more finding waiting.
    env.automations.stop();
    ran(`${words} after the restart`, false);
    const again = macCloudRuns({ client: () => mac, dir: () => env.cloudDir, now: env.now, pollMs: 1_000_000_000 });
    closers.push(() => again.stop());
    await again.pass();
    await look(again.alerts);
    expect(reports()).toHaveLength(4);
    expect(reports().every((r) => r.sentTo === null && r.cloud)).toBe(true);

    // Nor is it kept where a later turn would read it: only Needs you has the words.
    const stored = [...holding(appDataDir(), words), ...holding(homedir(), words)];
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.filter((path) => !path.startsWith(join('command-reports', env.id)) && path !== 'cloud-alerts.json')).toEqual([]);

    // The same automation run by this Mac still sends its output to its chat.
    setCommandRunHooks({ findThread: () => env.chat, env: async () => ({ PATH: process.env.PATH }) });
    await fireCommandAutomation(env.id);
    expect(turns).toHaveBeenCalledTimes(1);
    expect(turns.mock.calls[0]![0]).toBe(env.chat.id);
    expect(turns.mock.calls[0]![1]).toContain('LOCAL finding');
    expect(turns.mock.calls[0]![1]).not.toContain(words);
  });
});
