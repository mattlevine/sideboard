/** F17: the shared contract of prompt automations in the cloud (docs/system/cloud-automations-prompts.md). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { cloudRunsRecord, putCloudRunsRecord } from '../../store/schedule-cloud.js';
import { generateSigningKeyPair } from '../keys.js';
import type { CloudHost } from '../host/cloud-host.js';
import { HostAutomationLead, type AutomationOutcome } from '../host/host-automation-lead.js';
import { automationLeadOf, welcomeFeatures, type HostPromptAutomations } from '../host/host-automation-wiring.js';
import { releasableItems } from '../host/launch-release.js';
import { takeoverLimits, type WorkspaceRow } from '../host/machine-registry.js';
import { createAsked, MachineKinds } from '../host/orchestration.js';
import type { WorkspacePoolManager } from '../host/host-pool.js';
import type { VaultItem } from '../host/host-store.js';
import { hasNoCheckout } from '../workspace/wire.js';
import { promptRunEndOf } from '../workspace/prompt-run-wire.js';
import { isCloudSwitchOn } from './cloud-switch.js';
import { signGrant } from './grant.js';
import { claimedPrompt, isPromptCommand, parsePromptCommand, parsePromptSpec, signPromptSpec, verifyPromptSpec } from './prompt-spec.js';
import { PROMPT_AUTOMATIONS_FEATURE, PROMPT_RUN_LIMIT_MS, type PromptAutomationSpec } from './prompt-types.js';
import { AUTOMATIONS_FEATURE, type AutomationGrant } from './types.js';

const MIN = 60_000;
/** A Monday. */
const T0 = Date.UTC(2027, 0, 4, 12, 0, 0);

const spec: PromptAutomationSpec = {
  id: 'morning-notes',
  name: 'Morning notes',
  when: { kind: 'weekly', days: [1], time: '09:00', tz: 'Europe/Paris' },
  prompt: 'Summarize yesterday’s commits.',
  attachments: [{ id: 'a1', name: 'notes.md', kind: 'file', content: 'made up' }],
  chatId: null,
  project: { projectId: 'proj_1', repo: 'example/widgets', path: '/Users/alex/code/widgets' },
  agent: 'codex',
  model: null,
  effort: 'high',
  fast: null,
  planMode: false,
  autonomy: 'full',
  archiveChat: true,
  home: '/Users/alex',
};

describe('a prompt automation’s spec', () => {
  it('is taken whole, with or without a project', () => {
    expect(parsePromptSpec(spec)).toEqual(spec);
    const global: PromptAutomationSpec = { ...spec, project: null, agent: 'claude', chatId: 'chat-1' };
    expect(parsePromptSpec(global)).toEqual(global);
  });

  it.each([
    ['an extra field', { safeToRunTwice: true }],
    ['no prompt', { prompt: '' }],
    ['no project and an agent whose shell cannot be taken away', { project: null }],
    ['a project path outside the home folder', { project: { ...spec.project!, path: '/etc/widgets' } }],
    ['a repository that is not one', { project: { ...spec.project!, repo: 'widgets' } }],
    ['an effort by another name', { effort: 'normal' }],
    ['attachments past the cap', { attachments: [{ id: 'a', name: 'big', kind: 'file', content: 'x'.repeat(1_000_001) }] }],
    ['an unknown schedule', { when: { kind: 'sometimes' } }],
  ])('is refused with %s', (_what, change) => {
    expect(parsePromptSpec({ ...spec, ...change })).toBeNull();
  });

  it('may have no prompt of its own when it waits for a ticket', () => {
    expect(parsePromptSpec({ ...spec, prompt: '', when: { kind: 'ticket-assigned' } })).not.toBeNull();
  });

  it('verifies only as signed, by that device, for that host', () => {
    const device = generateSigningKeyPair();
    const signed = signPromptSpec(device, { spec, host: 'host-1', at: T0 });
    const expectation = { signer: device.publicKey, host: 'host-1' };
    expect(verifyPromptSpec(signed, expectation)).toEqual(spec);
    expect(verifyPromptSpec(signed, { ...expectation, host: 'host-2' })).toBeNull();
    expect(verifyPromptSpec(signed, { ...expectation, signer: generateSigningKeyPair().publicKey })).toBeNull();
    expect(verifyPromptSpec({ ...signed, spec: { ...spec, prompt: 'Delete them.' } }, expectation)).toBeNull();
  });

  it('cannot be stood in for by a command grant’s signature', () => {
    const device = generateSigningKeyPair();
    const command = signGrant(device, { grant: { id: spec.id } as AutomationGrant, host: 'host-1', at: T0 });
    expect(verifyPromptSpec({ ...command, spec }, { signer: device.publicKey, host: 'host-1' })).toBeNull();
  });

  it('crosses as its own commands', () => {
    const approval = signPromptSpec(generateSigningKeyPair(), { spec, host: 'host-1', at: T0 });
    expect(parsePromptCommand({ cmd: 'prompt-put', approval, paused: false })).toEqual({ cmd: 'prompt-put', approval, paused: false });
    expect(parsePromptCommand({ cmd: 'prompt-pause', id: spec.id, paused: true })).not.toBeNull();
    expect(parsePromptCommand({ cmd: 'prompt-remove', id: spec.id, at: T0 })).not.toBeNull();
    expect(parsePromptCommand({ cmd: 'prompt-remove', id: '../x', at: T0 })).toBeNull();
    expect(isPromptCommand({ cmd: 'prompt-pause' })).toBe(true);
    expect(isPromptCommand({ cmd: 'pause' })).toBe(false);
  });
});

describe('the one switch', () => {
  it('reads an approval made before it as on, and a stopped one as off', () => {
    const approval = signGrant(generateSigningKeyPair(), { grant: { id: 'cmd-1' } as AutomationGrant, host: 'host-1', at: T0 });
    putCloudRunsRecord({ id: 'cmd-1', approval, signedAt: T0, seal: 'seal', keyExpiry: {}, removed: false, warned: [] });
    expect(isCloudSwitchOn(cloudRunsRecord('cmd-1'))).toBe(true);
    putCloudRunsRecord({ ...cloudRunsRecord('cmd-1')!, approval: null, seal: '', removed: true });
    expect(isCloudSwitchOn(cloudRunsRecord('cmd-1'))).toBe(false);
    expect(isCloudSwitchOn(cloudRunsRecord('never-asked'))).toBe(false);
  });
});

describe('the claim both kinds share', () => {
  const every = { kind: 'every', every: '2h' } as const;

  it('gives a prompt run longer than a command’s, and never calls it safe to run twice', () => {
    expect(claimedPrompt({ id: 'p1', when: every })).toEqual({ id: 'p1', when: every, safeToRunTwice: false, runLimitMs: PROMPT_RUN_LIMIT_MS });
    let now = T0;
    let seq = 0;
    const ended: AutomationOutcome[] = [];
    const lead = new HostAutomationLead({
      grants: () => [{ id: 'c1', when: every, safeToRunTwice: false }, claimedPrompt({ id: 'p1', when: every })],
      load: () => null,
      save: () => undefined,
      run: () => Promise.reject(new Error('the Mac has both')),
      ended: (outcome) => ended.push(outcome),
      now: () => now,
      audit: () => undefined,
    });
    const say = (message: Record<string, unknown>) => ({ boot: 'b', seq: ++seq, ...message });
    lead.hear(say({ type: 'automation-beat', runs: [] }));
    now += 120 * MIN;
    const runs = [
      { run: 'r-c', id: 'c1', due: T0 + 120 * MIN, ago: 0 },
      { run: 'r-p', id: 'p1', due: T0 + 120 * MIN, ago: 0 },
    ];
    for (const r of runs) expect(lead.claim(say({ type: 'automation-claim', ...r }))?.claim).toEqual({ granted: true });
    const pass = (ms: number) => {
      for (let at = 0; at < ms; at += 15_000) {
        now += 15_000;
        lead.hear(say({ type: 'automation-beat', runs }));
        lead.tick(15_000, true, true);
      }
    };
    pass(30 * MIN);
    expect(ended.map((o) => o.id)).toEqual(['c1']);
    pass(31 * MIN);
    expect(ended.map((o) => o.id)).toEqual(['c1', 'p1']);
  });
});

describe('the host’s seam', () => {
  const dirs: string[] = [];
  const hostWith = (lists: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-prompt-seam-'));
    dirs.push(dir);
    const clock = { now: T0 };
    const prompts = {
      holds: (id: string) => id === 'p1',
      list: vi.fn(() => [claimedPrompt({ id: 'p1', when: { kind: 'every', every: '5m' } })]),
      run: vi.fn(async () => undefined),
      ended: vi.fn(),
    } satisfies HostPromptAutomations;
    const commandRun = vi.fn();
    const host = {
      opts: { lists, automations: { store: { list: () => [] }, run: commandRun, prompts } },
      store: { dir, stopped: false },
      now: () => clock.now,
      audit: () => undefined,
      say: () => undefined,
      locked: false,
    } as unknown as CloudHost;
    return { host, clock, prompts, commandRun };
  };

  it('fires a prompt automation through its own side, only where the host lists it', async () => {
    const on = hostWith([AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE]);
    const off = hostWith([AUTOMATIONS_FEATURE]);
    for (const h of [on, off]) {
      const lead = automationLeadOf(h.host)!;
      lead.tick(15_000, true, true);
      h.clock.now += 6 * MIN;
      lead.tick(6 * MIN, true, true);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(on.prompts.run).toHaveBeenCalledWith({ id: 'p1', due: T0 + 5 * MIN });
    expect(on.prompts.ended).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1', outcome: 'counted', by: 'cloud' }));
    expect(on.commandRun).not.toHaveBeenCalled();
    expect(off.prompts.list).not.toHaveBeenCalled();
    expect(welcomeFeatures(on.host).features).toEqual([AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE]);
    expect(welcomeFeatures(off.host).features).toEqual([AUTOMATIONS_FEATURE]);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
});

describe('the automation workspace kind', () => {
  const row = (over: Partial<WorkspaceRow>) => ({ project: 'proj_1', repo: 'example/widgets', ...over }) as WorkspaceRow;
  const key = { id: 'k1', version: 1, project: 'proj_1', kind: 'env', name: 'WIDGET_TOKEN', value: 'made-up', cloudOnly: true, cloudOnlyConfirmed: true } as unknown as VaultItem;

  it('has a checkout and its project’s keys, unlike an orchestration chat', () => {
    expect(hasNoCheckout('automation')).toBe(false);
    expect(hasNoCheckout('orchestration')).toBe(true);
    const env = (kind: WorkspaceRow['kind']) => releasableItems([key], row({ kind }), null, new Set(), true).env;
    expect(env('automation')).toEqual({ WIDGET_TOKEN: 'made-up' });
    expect(env('orchestration')).toEqual({});
  });

  it('starts only on an image that says it knows it, and then runs setup', () => {
    const kinds = new MachineKinds();
    kinds.hello('old', ['orchestration']);
    kinds.hello('new', ['orchestration', 'automation']);
    expect(kinds.refusal(row({ kind: 'automation' }), 'old', 'claude')).toMatch(/older than your cloud host/);
    expect(kinds.refusal(row({ kind: 'automation' }), 'new', 'setup')).toBeNull();
    expect(kinds.refusal(row({ kind: 'orchestration' }), 'new', 'setup')).not.toBeNull();
  });

  it('is held to the takeover limits wherever a prompt automation runs', () => {
    expect(takeoverLimits(row({ promptAutomation: { id: 'p1', macPath: null } }))).toBe(true);
    expect(takeoverLimits(row({ kind: 'orchestration', promptAutomation: { id: 'p1', macPath: null } }))).toBe(true);
    expect(takeoverLimits(row({}))).toBe(false);
  });

  it('is never made by a device', async () => {
    const create = vi.fn(async () => ({ state: 'applied' as const, outcome: {} }));
    const pool = { create, host: { state: { owner: 'mac' } } } as unknown as WorkspacePoolManager;
    const asked = { project: 'proj_1', repo: 'example/widgets', branch: 'main', title: 't', harness: 'claude' as const };
    await createAsked(pool, 'op-1', { ...asked, promptAutomation: { id: 'p1', macPath: null } });
    expect(create).toHaveBeenCalledWith('op-1', asked);
    expect((await createAsked(pool, 'op-2', { ...asked, kind: 'automation' })).state).toBe('refused');
  });
});

describe('how a run’s turn ended', () => {
  const end = (state: string, promptRun?: unknown) => promptRunEndOf({ chatId: 'c', turnId: 't', state, promptRun });

  it('counts only a turn that finished and said nothing was missing', () => {
    expect(end('done', { run: 'r1' })).toEqual({ run: 'r1', counted: true, reason: null });
    expect(end('failed', { run: 'r1' })).toEqual({ run: 'r1', counted: false, reason: 'the turn ended failed' });
    expect(end('done', { run: 'r1', cannot: 'that script is not here' })).toEqual({ run: 'r1', counted: false, reason: 'that script is not here' });
    expect(end('running', { run: 'r1' })).toBeNull();
    expect(end('done')).toBeNull();
  });
});
