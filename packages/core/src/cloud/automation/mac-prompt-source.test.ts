/** F17: what the Mac tells its cloud it claims, from the app's own wiring (docs/system/cloud-automations-prompts.md). */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scheduleGate, setScheduleGate } from '../../orchestrator/schedule-gate.js';
import { appDataDir } from '../../store/paths.js';
import { setCloudRunsHost } from '../../store/schedule-cloud.js';
import { promptCloudPath, putPromptCloudRecord, readPromptCloudRecords } from '../../store/schedule-prompt-cloud.js';
import { createSchedule, deleteSchedule, updateSchedule } from '../../store/schedules.js';
import type { CloudClient } from '../client/cloud-client.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import { updateMacCloudState } from '../mac-state.js';
import { macCloudRuns } from './mac-automations.js';
import { macAutomationsPath } from './mac-ledger.js';
import { recordedPromptAutomations, rememberPromptRows } from './mac-prompt-source.js';
import { recordedCloudAutomations } from './mac-source.js';
import { macAutomations, setCloudAutomationSource } from './mac-wiring.js';
import { promptSpecHash } from './prompt-spec.js';
import { PROMPT_AUTOMATIONS_FEATURE, type HostPromptRow, type PromptAutomationSpec } from './prompt-types.js';
import { AUTOMATIONS_FEATURE } from './types.js';
import { automationReplyType } from './wire.js';

let dir: string;
let ids: string[] = [];

const newSchedule = (): string => {
  const task = createSchedule({ prompt: 'Summarize yesterday’s commits.', when: { kind: 'every', every: '2h' }, createdBy: 'ui' });
  ids.push(task.id);
  return task.id;
};

const specFor = (id: string): PromptAutomationSpec => ({
  v: 2,
  uses: USES_NOTHING,
  id,
  name: 'Morning notes',
  when: { kind: 'every', every: '2h' },
  prompt: 'Summarize yesterday’s commits.',
  attachments: [],
  chatId: null,
  project: null,
  agent: 'claude',
  model: null,
  effort: 'high',
  fast: null,
  planMode: false,
  autonomy: 'full',
  archiveChat: true,
  home: '/Users/alex',
});

const approve = (spec: PromptAutomationSpec): void =>
  putPromptCloudRecord({ id: spec.id, approval: { spec, host: 'host-key', at: 1, signer: 'device', sig: 'made-up' }, signedAt: 1, seal: '', removed: false });

const rowFor = (spec: PromptAutomationSpec, over: Partial<HostPromptRow> = {}): HostPromptRow => ({
  id: spec.id,
  specHash: promptSpecHash(spec),
  approvedAt: 1,
  paused: false,
  ready: true,
  missing: [],
  setAt: 0,
  version: null,
  macVersion: null,
  ...over,
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mac-prompt-source-'));
});

afterEach(() => {
  setScheduleGate(null);
  setCloudAutomationSource(null);
  setCloudRunsHost(null);
  for (const id of ids) deleteSchedule(id);
  ids = [];
  rmSync(promptCloudPath(), { force: true });
  rmSync(dir, { recursive: true, force: true });
});

describe('the Mac’s claim on prompt automations', () => {
  it('is said to the cloud, for one the host listed as ready, by the app’s own wiring', async () => {
    const id = newSchedule();
    approve(specFor(id));
    updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'entry', relayAckAt: 1 }, automationsHome: appDataDir() }), dir);
    writeFileSync(macAutomationsPath(dir), JSON.stringify({ v: 1, listed: true, runs: [] }));

    const sent: Array<Record<string, unknown>> = [];
    const client = {
      role: 'owner',
      hostKey: 'host-key',
      hostLists: [AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE],
      hostOnline: true,
      state: {},
      isOpen: () => true,
      close: vi.fn(),
      request: async (message: Record<string, unknown>) => {
        sent.push(message);
        if (message.type === 'automation-list') return { type: 'automation-rows', rows: [], newest: 0, prompts: [rowFor(specFor(id))] };
        const reply = automationReplyType(String(message.boot), Number(message.seq));
        return { type: reply, automations: [], runs: [], claim: { granted: true } };
      },
    } as unknown as CloudClient;

    // The two halves the desktop puts together (cloud/mac-agent.ts): neither is handed the claim source here.
    const cloudRuns = macCloudRuns({ client: () => client, dir: () => dir });
    const beat = macAutomations(() => client, () => dir);
    try {
      await cloudRuns.pass();
      beat.start();
      const gate = scheduleGate(id);
      expect(gate).not.toBeNull();
      const answer = await gate!.claim(id, { manual: true });
      expect(sent.find((message) => message.type === 'automation-claim')).toMatchObject({ id, prompts: true });
      expect(answer.run).toBeDefined();
      answer.run!.done(true);
    } finally {
      cloudRuns.stop();
      await beat.quit('quit');
    }
  });

  it('is set on the source the app registers', () => {
    expect(recordedCloudAutomations.claimsPrompts).toBe(true);
  });

  it.each([
    ['not ready', { ready: false, missing: ['a key'] }],
    ['paused there', { paused: true }],
    ['of another spec', { specHash: 'another' }],
  ])('takes none the host lists as %s', (_what, over) => {
    const id = newSchedule();
    approve(specFor(id));
    setCloudRunsHost('host-key');
    rememberPromptRows([rowFor(specFor(id), over)]);
    expect(recordedPromptAutomations()).toEqual([]);
  });

  it('keeps the spec the host still holds while a newer one is on its way, and drops it when the host has no row', () => {
    const id = newSchedule();
    const held = specFor(id);
    approve(held);
    setCloudRunsHost('host-key');
    rememberPromptRows([rowFor(held)]);
    approve({ ...held, prompt: 'List the open pull requests.' });
    putPromptCloudRecord({ ...readPromptCloudRecords()[0]!, hostSpec: held });
    rememberPromptRows([rowFor(held)]);
    expect(recordedPromptAutomations().map((a) => a.id)).toEqual([id]);
    rememberPromptRows([]);
    expect(recordedPromptAutomations()).toEqual([]);
  });

  it('leaves out one turned off here, and all of them without a cloud host', () => {
    const id = newSchedule();
    approve(specFor(id));
    setCloudRunsHost('host-key');
    rememberPromptRows([rowFor(specFor(id))]);
    expect(recordedPromptAutomations()).toMatchObject([{ id, safeToRunTwice: false, needsMacClaim: true }]);
    setCloudRunsHost(null);
    expect(recordedPromptAutomations()).toEqual([]);
    setCloudRunsHost('host-key');
    updateSchedule(id, { enabled: false });
    expect(recordedPromptAutomations()).toEqual([]);
  });
});
