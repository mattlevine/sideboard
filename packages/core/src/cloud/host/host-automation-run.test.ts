import { afterEach, describe, expect, it } from 'vitest';
import { RESULT_MARKER, SANDBOX, type SandboxRequest } from '../automation/sandbox.js';
import { AUTOMATIONS_FEATURE, type AutomationBundle, type AutomationRunResult } from '../automation/types.js';
import { workspacePolicy } from '../sprites/egress.js';
import { automationLabel, automationSpriteName, automationTemplateName, stackLabel, workspaceSpriteName } from '../sprites/naming.js';
import { ensureAutomationTemplate, ensureTemplate, mintAutomationToken, mintStackTokens } from '../sprites/provision.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { approveAsOwner } from '../testing/flows.js';
import { lockNow } from './host-effects.js';
import { AutomationRunRefused, parseResult, startAutomations, type AutomationSandboxes } from './host-automation-run.js';
import { openCards } from './host-journal-ops.js';
import { shippedHostFeatures } from './host-options.js';

/**
 * A firing on the host (docs/system/cloud-automations-sandbox.md): the real
 * host and Sprites client, the fake platform, and a stand-in for the machine's
 * answer (workspace/automation-run.test.ts runs the machine's own code).
 */

const STACK = 'sbsp';
/** Enough CPU seconds to cost `dollars` at list price. */
const spend = (dollars: number) => (dollars / 0.0385) * 3600;

const QUIET: AutomationRunResult = { attempts: [{ status: 'exit0', output: 'OK\n' }], notifications: [], quiet: true, counted: true, refused: [], state: [] };

const bundle = (id = 'a1'): AutomationBundle => ({
  version: 'v1',
  grant: { id, name: 'Disk watch', when: { kind: 'interval', minutes: 30 }, chatId: 'c1', command: '/bin/echo OK', cwd: '/Users/sam/watch', home: '/Users/sam', variables: {}, keyNames: [], timeoutMinutes: 5, sourceFiles: [], stateFiles: ['/Users/sam/watch/seen.json'], limits: { maxRequestsPerRun: 10 }, safeToRunTwice: true },
  files: [],
});

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function setup(opts: { features?: boolean; usage?: boolean; maxSpriteCents?: number } = {}) {
  const stack: CloudStack = await startCloudStack();
  cleanup.push(() => stack.close());
  await approveAsOwner(stack);
  await until(() => stack.host.hostState === 'serving', 5000, 'host serving');
  // The gate, as the last slice leaves it: set after the client's session, which signs the features it knows.
  if (opts.features !== false) Object.assign(stack.host, { features: { ...shippedHostFeatures(), [AUTOMATIONS_FEATURE]: true } });

  const server: FakeSpritesServer = await startFakeSprites();
  cleanup.push(() => server.close());
  const requests: { sprite: string; user: string; request: SandboxRequest }[] = [];
  const answer = { value: QUIET };
  server.fake.onExec((s, argv, user) => {
    if (argv[0] !== SANDBOX.node || argv[2] !== SANDBOX.app) return null;
    requests.push({ sprite: s.name, user, request: JSON.parse(s.tmpfs.get(argv[3]!)!) as SandboxRequest });
    return { exitCode: 0, stdout: `${RESULT_MARKER}${JSON.stringify({ ok: true, result: answer.value })}\n`, stderr: '' };
  });
  const admin = new SpritesHttp(server.fake.orgToken(), server.url);
  // The fork token names the workspaces' template too.
  await ensureTemplate(admin, { stack: STACK, release: '1', policy: workspacePolicy() });
  const template = await ensureAutomationTemplate(admin, { stack: STACK, release: '1', vercelVersion: '59.10.0', policy: workspacePolicy() });
  const automation = await mintAutomationToken(admin, STACK);
  const tokens = await mintStackTokens(admin, { stack: STACK, release: '1', maxSprites: 10, projectTemplates: [template.name] });
  const runner = startAutomations(stack.host, {
    stack: STACK,
    template: template.name,
    checkpoint: template.checkpoint,
    maxMonthlyCents: 2000,
    ...(opts.maxSpriteCents ? { maxSpriteCents: opts.maxSpriteCents } : {}),
    api: new SpritesHttp(automation.token, server.url),
    fork: new SpritesHttp(tokens.fork.token, server.url),
    ...(opts.usage === false ? {} : { usage: new SpritesHttp(tokens.usage.token, server.url) }),
    now: () => server.fake.now(),
    tickMs: 3_600_000,
  });
  cleanup.push(() => runner?.close());
  const spent = (sprite: string, dollars: number) => server.fake.usage.set(sprite, { cpuSec: spend(dollars), memoryByteSec: 0, writes: 0, at: server.fake.now() });
  const cards = () => Object.values(openCards(stack.host)).map((c) => String(c.fields.title));
  return { stack, server, fake: server.fake, admin, template, automation, runner: runner as AutomationSandboxes, requests, answer, spent, cards };
}

const code = (promise: Promise<unknown>) => promise.then(() => 'ran', (err: unknown) => (err instanceof AutomationRunRefused ? err.code : `other: ${String(err)}`));

describe('a firing on the host', () => {
  it('forks the automation’s own Sprite, carrying no stack label, hands it the bundle as root and stops it cold', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    await expect(s.runner.run(bundle(), { VERCEL_TOKEN: 'placeholder' })).resolves.toEqual(QUIET);
    expect(s.requests).toEqual([{ sprite: name, user: 'root', request: { bundle: bundle(), env: { VERCEL_TOKEN: 'placeholder' } } }]);
    const sprite = s.fake.get(name);
    expect(sprite.labels).toEqual([automationLabel(STACK)]);
    expect(sprite.labels).not.toContain(stackLabel(STACK));
    expect(sprite.status).toBe('cold');
    expect(sprite.tmpfs.size).toBe(0);
    expect(sprite.policy).toEqual(workspacePolicy());
    // Kept for the next firing; a new template replaces it.
    await s.runner.run(bundle(), {});
    expect(s.fake.sprites.get(name)).toBe(sprite);
    // The automations' token reaches no workspace.
    s.fake.create(s.fake.auth(s.fake.orgToken()), { name: workspaceSpriteName(STACK, '/repo/a', 'op1') });
    await expect(new SpritesHttp(s.automation.token, s.server.url).exec(workspaceSpriteName(STACK, '/repo/a', 'op1'), ['id'], { user: 'root' })).rejects.toMatchObject({ status: 403 });
  });

  it('remakes the Sprite from a new checkpoint, and refuses a template that carries the stack’s label', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    await s.runner.run(bundle(), {});
    const first = s.fake.get(name);
    const newer = await ensureAutomationTemplate(s.admin, { stack: STACK, release: '1', vercelVersion: '59.11.0', policy: workspacePolicy() });
    expect(newer.checkpoint).not.toBe(s.template.checkpoint);
    s.fake.get(automationTemplateName(STACK, '1')).labels.push(stackLabel(STACK));
    (s.runner as unknown as { o: { checkpoint: string } }).o.checkpoint = newer.checkpoint;
    expect(await code(s.runner.run(bundle(), {}))).toBe('sprite');
    expect(s.fake.get(name)).not.toBe(first);
    expect(s.requests).toHaveLength(1);
  });

  it('keeps only the state files the automation names, from a counted run', () => {
    const out = (result: Partial<AutomationRunResult>) => `noise\n${RESULT_MARKER}${JSON.stringify({ ok: true, result: { ...QUIET, ...result } })}\n`;
    const file = { path: '/Users/sam/watch/seen.json', role: 'state' as const, mtimeMs: 5, bytes: 'aGk' };
    expect(parseResult(out({ state: [file], refused: ['forged'] }), bundle())).toMatchObject({ state: [file], refused: [] });
    expect(parseResult(out({ counted: false, state: [file] }), bundle()).state).toBeNull();
    expect(() => parseResult(out({ state: [{ ...file, path: '/Users/sam/.ssh/id' }] }), bundle())).toThrow('not the files');
    expect(() => parseResult(out({ state: [file, file] }), bundle())).toThrow('not the files');
    expect(() => parseResult('nothing', bundle())).toThrow('no result');
  });

  it('runs nothing unless the host lists the feature', async () => {
    const s = await setup({ features: false });
    expect(s.runner).toBeNull();
  });

  it('a firing never overlaps one of the same automation; `stop` ends it', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached = false;
    const first = code(s.runner.run(bundle(), {}, { prepare: async () => ((reached = true), await held) }));
    await until(() => reached, 5000, 'the run is going');
    expect(await code(s.runner.run(bundle(), {}))).toBe('busy');
    await s.runner.stop('a1', 'paused');
    expect(s.fake.get(name).status).toBe('cold');
    release();
    expect(await first).toBe('stopped');
    expect(s.requests).toEqual([]);
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
    await s.runner.destroy('a1');
    expect(s.fake.sprites.has(name)).toBe(false);
  });

  it('Lock stops a running automation Sprite and starts no other', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let reached = false;
    const first = code(s.runner.run(bundle(), {}, { prepare: async () => ((reached = true), await held) }));
    await until(() => reached, 5000, 'the run is going');
    expect(s.fake.get(name).status).toBe('running');
    lockNow(s.stack.host);
    await until(() => s.fake.get(name).status === 'cold', 5000, 'Lock stopped it');
    release();
    expect(await first).toBe('locked');
    expect(await code(s.runner.run(bundle('a2'), {}))).toBe('locked');
  });

  it('stops only automations at their budget, warning at 80%, and leaves the workspaces’ spend out', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    // Far over the workspaces' budget: automations still run.
    s.spent(workspaceSpriteName(STACK, '/repo/a', 'op1'), 500);
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
    expect(s.cards()).toEqual([]);
    s.spent(name, 16.5);
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
    expect(s.cards()).toEqual(['Cloud automations spent $16.50 of $20.00 this month']);
    s.spent(name, 20.5);
    expect(await code(s.runner.run(bundle(), {}))).toBe('budget');
    expect(await code(s.runner.run(bundle('a2'), {}))).toBe('budget');
    expect(s.cards()).toContain('Cloud automations reached their $20.00 monthly budget and stopped');
    expect(s.cards()).toHaveLength(2);
    expect(s.requests).toHaveLength(2);
  });

  it('holds each Sprite’s own limit', async () => {
    const s = await setup({ maxSpriteCents: 500 });
    s.spent(automationSpriteName(STACK, 'a1'), 6);
    expect(await code(s.runner.run(bundle(), {}))).toBe('sprite-limit');
    expect(await code(s.runner.run(bundle('a2'), {}))).toBe('ran');
    expect(s.cards()).toEqual(['A cloud automation reached its $5.00 spend limit for the month']);
  });

  it('starts none when its usage cannot be read', async () => {
    const s = await setup({ usage: false });
    expect(await code(s.runner.run(bundle(), {}))).toBe('usage-unknown');
    expect(s.requests).toEqual([]);
  });
});
