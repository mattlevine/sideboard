/** F17: the shared contract of prompt automations in the cloud (docs/system/cloud-automations-prompts.md). */
import { describe, expect, it, vi } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from '../../store/orchestrator-thread.js';
import { cloudRunsRecord, putCloudRunsRecord } from '../../store/schedule-cloud.js';
import type { ScheduleWhen } from '../../store/schedule-when.js';
import { canonicalJson, utf8 } from '../encoding.js';
import { generateSigningKeyPair, LINE_PREFIX, signLine } from '../keys.js';
import { HostAutomationLead, type AutomationOutcome } from '../host/host-automation-lead.js';
import { releasableItems } from '../host/launch-release.js';
import { takeoverLimits, type WorkspaceRow } from '../host/machine-registry.js';
import { createAsked, MachineKinds } from '../host/orchestration.js';
import type { WorkspacePoolManager } from '../host/host-pool.js';
import type { VaultItem } from '../host/host-store.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import { hasNoCheckout, hasNoRepo } from '../workspace/wire.js';
import { PROMPT_RUN_OP, PROMPT_RUN_PRINCIPAL, promptRunEndOf, type PromptRunPayload } from '../workspace/prompt-run-wire.js';
import { isCloudSwitchOn } from './cloud-switch.js';
import { signGrant, signSet } from './grant.js';
import { claimedPrompt, isPromptCommand, parsePromptCommand, parsePromptSpec, promptContentBytes, promptRunLimitMs, promptVersionOf, signPromptSpec, verifyPromptSpec } from './prompt-spec.js';
import { PROMPT_CONTENT_BYTES_MAX, PROMPT_RUN_LIMIT_MS, PROMPT_SHORT_RUN_LIMIT_MS, type PromptAutomationSpec } from './prompt-types.js';
import type { AutomationGrant } from './types.js';

const MIN = 60_000;
/** A Monday. */
const T0 = Date.UTC(2027, 0, 4, 12, 0, 0);

const spec: PromptAutomationSpec = {
  v: 2,
  uses: USES_NOTHING,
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
    // With no project the run still has a shell, so any agent the cloud knows may run it.
    const global: PromptAutomationSpec = { ...spec, project: null, chatId: 'chat-1' };
    expect(parsePromptSpec(global)).toEqual(global);
  });

  it.each([
    ['an extra field', { safeToRunTwice: true }],
    ['no prompt', { prompt: '' }],
    ['the version before it', { v: 1 }],
    ['a project’s keys without the project', { project: null, uses: { ...USES_NOTHING, network: { mode: 'sealed', hosts: [] }, projectKeys: ['WIDGET_TOKEN'] } }],
    ['nothing said of what it uses', { uses: undefined }],
    ['a project path outside the home folder', { project: { ...spec.project!, path: '/etc/widgets' } }],
    ['a repository that is not one', { project: { ...spec.project!, repo: 'widgets' } }],
    ['an effort by another name', { effort: 'normal' }],
    ['attachments past the cap', { attachments: [{ id: 'a', name: 'big', kind: 'file', content: 'x'.repeat(PROMPT_CONTENT_BYTES_MAX) }] }],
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

  it('is signed as a prompt: the same words under another kind, or none, do not verify', () => {
    const device = generateSigningKeyPair();
    const signedAs = (kind: string | undefined) => {
      const bytes = utf8(canonicalJson({ v: 1, ...(kind ? { kind } : {}), host: 'host-1', at: T0, spec }));
      const sig = signLine(device.secretKey, LINE_PREFIX.automation, bytes);
      return verifyPromptSpec({ spec, host: 'host-1', at: T0, signer: device.publicKey, sig }, { signer: device.publicKey, host: 'host-1' });
    };
    expect(signedAs('prompt')).toEqual(spec);
    expect(signedAs('grant')).toBeNull();
    expect(signedAs(undefined)).toBeNull();
  });

  it('fits one frame to a workspace, counted in bytes and not characters', () => {
    // Three bytes a character: far under the character cap, and over the byte cap.
    expect(parsePromptSpec({ ...spec, attachments: [{ id: 'a', name: 'n', kind: 'file', content: '€'.repeat(300_000) }] })).toBeNull();
    const room = PROMPT_CONTENT_BYTES_MAX - promptContentBytes(spec.prompt, [{ id: 'a', name: 'n', kind: 'file', content: '' }]);
    const full: PromptAutomationSpec = { ...spec, attachments: [{ id: 'a', name: 'n', kind: 'file', content: '\n'.repeat(Math.floor(room / 2)) }] };
    expect(parsePromptSpec(full)).toEqual(full);
    const payload: PromptRunPayload = { run: 'cloud-000000000000000000000000', chatId: 'c'.repeat(64), title: '€'.repeat(200), text: `[Scheduled: ${'€'.repeat(200)}]\n${full.prompt}`, attachments: full.attachments, model: null, effort: 'high', fast: null, planMode: false, reset: true, bundle: 'b'.repeat(43) };
    const frame = JSON.stringify({ type: 'op', op: { opId: 'o'.repeat(128), kind: PROMPT_RUN_OP, target: `workspace:ws_${'w'.repeat(40)}`, principal: PROMPT_RUN_PRINCIPAL, payload, fp: 'f'.repeat(64), createdAt: T0 } });
    expect(Buffer.byteLength(frame)).toBeLessThan(1024 * 1024);
  });

  it('carries its queries under the person’s signature', () => {
    const device = generateSigningKeyPair();
    const limits = { supabase: { projects: ['widgets'], settingFields: [], maxWindowMinutes: 60 }, maxRequestsPerRun: 5 };
    const uses = { ...USES_NOTHING, limits, queries: [{ project: 'widgets', text: 'select count(*) from parts' }], network: { mode: 'sealed' as const, hosts: [] } };
    const signed = signPromptSpec(device, { spec: { ...spec, uses }, host: 'host-1', at: T0 });
    const by = { signer: device.publicKey, host: 'host-1' };
    expect(verifyPromptSpec(signed, by)?.uses.queries).toEqual(uses.queries);
    const added = { ...uses, queries: [...uses.queries, { project: 'widgets', text: 'select * from parts' }] };
    expect(verifyPromptSpec({ ...signed, spec: { ...signed.spec, uses: added } }, by)).toBeNull();
    // Another query is another version, so files sent for the old one do not stand for it.
    expect(promptVersionOf({ ...spec, uses: added }, [])).not.toBe(promptVersionOf({ ...spec, uses }, []));
  });

  it('crosses as its own commands', () => {
    const device = generateSigningKeyPair();
    const approval = signPromptSpec(device, { spec, host: 'host-1', at: T0 });
    const set = signSet(device, { id: spec.id, version: promptVersionOf(spec, []), host: 'host-1', at: T0 });
    const put = { cmd: 'prompt-put', approval, set, files: [], keys: {}, paused: false };
    expect(parsePromptCommand(put)).toEqual(put);
    // A key only for a connection the signed spec uses.
    const limits = { vercel: { teamId: 'team_widgets', projects: ['prj_widgets'], maxWindowMinutes: 60 }, maxRequestsPerRun: 5 };
    const connected = signPromptSpec(device, { spec: { ...spec, uses: { ...USES_NOTHING, limits, network: { mode: 'sealed', hosts: [] } } }, host: 'host-1', at: T0 });
    const keyed = { ...put, approval: connected, keys: { VERCEL_TOKEN: 'made-up' } };
    expect(parsePromptCommand(keyed)).toEqual(keyed);
    expect(parsePromptCommand({ ...put, keys: { VERCEL_TOKEN: 'made-up' } })).toBeNull();
    expect(parsePromptCommand({ ...keyed, keys: { SUPABASE_ACCESS_TOKEN: 'made-up' } })).toBeNull();
    expect(parsePromptCommand({ ...keyed, keys: { WIDGET_TOKEN: 'made-up' } })).toBeNull();
    expect(parsePromptCommand({ cmd: 'prompt-put', approval, paused: false })).toBeNull();
    for (const command of [
      { cmd: 'prompt-version', id: spec.id, set, files: [] },
      { cmd: 'prompt-keys', id: spec.id, keys: {} },
      { cmd: 'prompt-seen', id: spec.id, version: set.version },
      { cmd: 'prompt-state', id: spec.id, files: [], ago: 1000 },
      { cmd: 'prompt-took', id: spec.id, seq: 2 },
    ]) {
      expect(parsePromptCommand(command)).toEqual(command);
    }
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
    expect(claimedPrompt({ id: 'p1', when: every })).toEqual({ id: 'p1', when: every, safeToRunTwice: false, runLimitMs: PROMPT_RUN_LIMIT_MS, needsMacClaim: true });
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
    const say = (message: Record<string, unknown>) => ({ boot: 'b', seq: ++seq, prompts: true, ...message });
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

describe('how long a run keeps its claim', () => {
  it.each<[string, ScheduleWhen, boolean]>([
    ['every 5 minutes', { kind: 'every', every: '5m' }, true],
    ['every 59 minutes', { kind: 'every', every: '59m' }, true],
    ['every hour', { kind: 'every', every: '1h' }, false],
    ['a cron every 10 minutes of one hour', { kind: 'cron', expr: '*/10 9 * * *', tz: 'Europe/Paris' }, true],
    ['a cron twice in half an hour, once a week', { kind: 'cron', expr: '0,30 9 * * 1' }, true],
    ['an hourly cron', { kind: 'cron', expr: '0 * * * *' }, false],
    ['a daily cron', { kind: 'cron', expr: '0 9 * * *' }, false],
    ['a weekly time', { kind: 'weekly', days: [1], time: '09:00' }, false],
    ['one time', { kind: 'once', at: '2027-01-04T09:00:00.000Z' }, false],
    ['an assigned ticket', { kind: 'ticket-assigned' }, false],
  ])('%s', (_what, when, short) => {
    expect(promptRunLimitMs(when)).toBe(short ? PROMPT_SHORT_RUN_LIMIT_MS : PROMPT_RUN_LIMIT_MS);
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

  it('gets no project’s keys, nor the shared ones, without a project', () => {
    expect(hasNoRepo({ kind: 'automation', repo: '' })).toBe(true);
    expect(hasNoRepo({ kind: 'automation', repo: 'example/widgets' })).toBe(false);
    // A repository's workspace never lacks one, and a row made before this has none written.
    expect(hasNoRepo({ repo: '' })).toBe(false);
    const global = { ...key, project: '' } as VaultItem;
    expect(releasableItems([global], row({ kind: 'automation', repo: '', project: GLOBAL_WORKSPACE_ID }), null, new Set(), true).env).toEqual({});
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
    expect(takeoverLimits(row({ promptAutomation: { id: 'p1', macPath: null, sealed: false } }))).toBe(true);
    expect(takeoverLimits(row({ kind: 'orchestration', promptAutomation: { id: 'p1', macPath: null, sealed: false } }))).toBe(true);
    expect(takeoverLimits(row({}))).toBe(false);
  });

  it('is never made by a device', async () => {
    const create = vi.fn(async () => ({ state: 'applied' as const, outcome: {} }));
    const pool = { create, host: { state: { owner: 'mac' } } } as unknown as WorkspacePoolManager;
    const asked = { project: 'proj_1', repo: 'example/widgets', branch: 'main', title: 't', harness: 'claude' as const };
    await createAsked(pool, 'op-1', { ...asked, promptAutomation: { id: 'p1', macPath: null, sealed: false } });
    expect(create).toHaveBeenCalledWith('op-1', asked);
    expect((await createAsked(pool, 'op-2', { ...asked, kind: 'automation' })).state).toBe('refused');
  });
});

describe('how a run’s turn ended', () => {
  const end = (state: string, promptRun?: unknown) => promptRunEndOf({ chatId: 'c', turnId: 't', state, promptRun });

  it('counts only a turn that finished and said nothing was missing', () => {
    expect(end('done', { run: 'r1' })).toEqual({ run: 'r1', counted: true, reason: null });
    expect(end('failed', { run: 'r1' })).toEqual({ run: 'r1', counted: false, reason: 'the turn ended failed' });
    const cannot = 'the widget catalogue was not found';
    expect(end('done', { run: 'r1', cannot })).toEqual({ run: 'r1', counted: false, reason: cannot });
    expect(end('running', { run: 'r1' })).toBeNull();
    expect(end('done')).toBeNull();
  });
});
