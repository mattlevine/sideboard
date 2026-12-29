import { afterEach, describe, expect, it, vi } from 'vitest';
import { RESULT_MARKER, type SandboxRequest } from '../automation/sandbox.js';
import { AUTOMATIONS_FEATURE, type AutomationBundle, type AutomationRunResult } from '../automation/types.js';
import { workspacePolicy } from '../sprites/egress.js';
import { automationLabel, automationSpriteName, automationTemplateName, stackLabel, workspaceSpriteName } from '../sprites/naming.js';
import { ensureAutomationTemplate, ensureTemplate, mintAutomationToken, mintStackTokens } from '../sprites/provision.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { FakeSpritesError } from '../testing/fake-sprites.js';
import type { SpritesApi } from '../sprites/sprites-api.js';
import { approveAsOwner } from '../testing/flows.js';
import { lockNow } from './host-effects.js';
import { DONE, GONE, POLL_SCRIPT, RUNNING, START_SCRIPT, STARTED } from './automation-exec.js';
import { AUTOMATION_RUNS_AT_ONCE, AutomationRunRefused, parseResult, startAutomations, type AutomationSandboxes } from './host-automation-run.js';
import { openCards } from './host-journal-ops.js';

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
  grant: { id, name: 'Disk watch', when: { kind: 'every', every: '30m' }, chatId: 'c1', command: '/bin/echo OK', cwd: '/Users/sam/watch', home: '/Users/sam', variables: {}, keyNames: [], timeoutMinutes: 5, sourceFiles: [], stateFiles: ['/Users/sam/watch/seen.json'], limits: { maxRequestsPerRun: 10 }, safeToRunTwice: true },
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
  // The one switch, turned on as the last slice leaves it.
  if (opts.features !== false) Object.assign(stack.host.opts, { lists: [AUTOMATIONS_FEATURE] });

  const server: FakeSpritesServer = await startFakeSprites();
  cleanup.push(() => server.close());
  const requests: { sprite: string; user: string; request: SandboxRequest; limitSeconds: string }[] = [];
  const answer = { value: QUIET };
  /** How the detached run goes: looks that find it still running, what happens at each, and how it ends. */
  const machine = { stillRunning: 0, looks: 0, onLook: () => {}, exit: 0, gone: false, lost: 0 };
  server.fake.onExec((s, argv, user) => {
    if (argv[2] === START_SCRIPT) {
      requests.push({ sprite: s.name, user, request: JSON.parse(s.tmpfs.get(argv[4]!)!) as SandboxRequest, limitSeconds: argv[5]! });
      return { exitCode: 0, stdout: `${STARTED}\n`, stderr: '' };
    }
    if (argv[2] !== POLL_SCRIPT) return null;
    machine.looks++;
    machine.onLook();
    if (machine.lost > 0 && machine.lost--) throw new FakeSpritesError(503, { error: 'try again' });
    if (machine.gone) return { exitCode: 0, stdout: `${GONE}\n`, stderr: '' };
    if (machine.stillRunning > 0 && machine.stillRunning--) return { exitCode: 0, stdout: `${RUNNING}\n`, stderr: '' };
    return { exitCode: 0, stdout: `\n${RESULT_MARKER}${JSON.stringify({ ok: true, result: answer.value })}\n\n${DONE} ${machine.exit}\n`, stderr: '' };
  });
  const admin = new SpritesHttp(server.fake.orgToken(), server.url);
  // The fork token names the workspaces' template too.
  await ensureTemplate(admin, { stack: STACK, release: '1', policy: workspacePolicy() });
  const template = await ensureAutomationTemplate(admin, { stack: STACK, release: '1', vercelVersion: '59.10.0', policy: workspacePolicy() });
  const automation = await mintAutomationToken(admin, STACK);
  /** A host's runner for one deploy's template, with that deploy's fork token. */
  const start = async (from: { name: string; checkpoint: string }, release = '1') => {
    const tokens = await mintStackTokens(admin, { stack: STACK, release, maxSprites: 10, projectTemplates: [from.name] });
    const runner = startAutomations(stack.host, {
      stack: STACK,
      template: from.name,
      checkpoint: from.checkpoint,
      maxMonthlyCents: 2000,
      ...(opts.maxSpriteCents ? { maxSpriteCents: opts.maxSpriteCents } : {}),
      api: new SpritesHttp(automation.token, server.url),
      fork: new SpritesHttp(tokens.fork.token, server.url),
      ...(opts.usage === false ? {} : { usage: new SpritesHttp(tokens.usage.token, server.url) }),
      now: () => server.fake.now(),
      tickMs: 3_600_000,
      pollMs: 1,
    });
    cleanup.push(() => runner?.close());
    return runner as AutomationSandboxes;
  };
  const runner = opts.features === false ? startAutomations(stack.host, {} as never) : await start(template);
  const spent = (sprite: string, dollars: number) => server.fake.usage.set(sprite, { cpuSec: spend(dollars), memoryByteSec: 0, writes: 0, at: server.fake.now() });
  const cards = () => Object.values(openCards(stack.host)).map((c) => String(c.fields.title));
  /** The client the runner holds, for a test to slow or watch. */
  const held = () => (runner as unknown as { o: { api: SpritesApi; fork: SpritesApi } }).o;
  return { stack, server, fake: server.fake, admin, template, automation, start, runner: runner as AutomationSandboxes, held, requests, answer, machine, spent, cards };
}

/** A promise and the call that resolves it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

const code = (promise: Promise<unknown>) => promise.then(() => 'ran', (err: unknown) => (err instanceof AutomationRunRefused ? err.code : `other: ${String(err)}`));

describe('a firing on the host', () => {
  it('forks the automation’s own Sprite, carrying no stack label, hands it the bundle as root and stops it cold', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    await expect(s.runner.run(bundle(), { VERCEL_TOKEN: 'placeholder' })).resolves.toEqual(QUIET);
    expect(s.requests).toEqual([{ sprite: name, user: 'root', request: { bundle: bundle(), env: { VERCEL_TOKEN: 'placeholder' } }, limitSeconds: '780' }]);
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

  it('forks again after a release upgrade, though the new template’s checkpoint has the same id', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    await s.runner.run(bundle(), {});
    const old = s.fake.get(name);
    await ensureTemplate(s.admin, { stack: STACK, release: '2', policy: workspacePolicy() });
    const newer = await ensureAutomationTemplate(s.admin, { stack: STACK, release: '2', vercelVersion: '59.10.0', policy: workspacePolicy() });
    expect([newer.name === s.template.name, newer.checkpoint]).toEqual([false, s.template.checkpoint]);
    s.fake.get(newer.name).checkpoints[0]!.disk.set('/app/release', '2');
    // The upgraded host: a new runner that reads what the last one recorded.
    const upgraded = await s.start(newer, '2');
    await upgraded.run(bundle(), {});
    expect(s.fake.get(name)).not.toBe(old);
    expect(s.fake.get(name).disk.get('/app/release')).toBe('2');
    const kept = s.fake.get(name);
    await upgraded.run(bundle(), {});
    expect(s.fake.get(name)).toBe(kept);
  });

  it('waits out a run longer than one exec may last, looking with short ones', async () => {
    const s = await setup();
    const long = bundle();
    long.grant.timeoutMinutes = 10;
    // 21 minutes of the platform's time; the fake refuses any exec asking for more than 10 (as documented).
    Object.assign(s.machine, { stillRunning: 7, onLook: () => s.fake.tick(3 * 60_000) });
    await expect(s.runner.run(long, {})).resolves.toEqual(QUIET);
    expect(s.machine.looks).toBe(8);
    expect(s.requests[0]!.limitSeconds).toBe('1380');
  });

  it('survives a lost answer, and says when a run never ends, was ended or went with a restart', async () => {
    const s = await setup();
    Object.assign(s.machine, { lost: 2 });
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
    // Many lost answers in a row do not throw a result away; only the run's deadline does.
    Object.assign(s.machine, { lost: 12 });
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
    Object.assign(s.machine, { lost: 1000, onLook: () => s.fake.tick(5 * 60_000) });
    expect(await code(s.runner.run(bundle(), {}))).toBe('run');
    Object.assign(s.machine, { lost: 0, stillRunning: 1000, onLook: () => s.fake.tick(5 * 60_000) });
    await expect(s.runner.run(bundle(), {})).rejects.toThrow('did not finish in time');
    // Killed well before its time is up: memory, not the clock.
    Object.assign(s.machine, { stillRunning: 0, onLook: () => {}, exit: 137 });
    await expect(s.runner.run(bundle(), {})).rejects.toThrow('likely out of memory');
    Object.assign(s.machine, { onLook: () => s.fake.tick(60 * 60_000) });
    await expect(s.runner.run(bundle(), {})).rejects.toThrow('did not finish in time');
    s.machine.onLook = () => {};
    Object.assign(s.machine, { exit: 0, gone: true });
    await expect(s.runner.run(bundle(), {})).rejects.toThrow('restarted during the run');
    expect(s.fake.get(automationSpriteName(STACK, 'a1')).status).toBe('cold');
  });

  it('keeps a good result when the cleanup after it fails', async () => {
    const s = await setup();
    const cleanupFails = () => Promise.reject(new Error('the pin was already gone'));
    await expect(s.runner.run(bundle(), {}, { prepare: async () => cleanupFails })).resolves.toEqual(QUIET);
    expect(s.fake.get(automationSpriteName(STACK, 'a1')).status).toBe('cold');
    expect(s.stack.host.store.audit().filter((e) => e.event === 'automation-cleanup-failed')).toHaveLength(1);
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
  });

  it('stops a machine left running before it fires, and does not fire if the stop fails', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    await s.runner.run(bundle(), {});
    s.fake.get(name).status = 'running';
    const stop = vi.spyOn(SpritesHttp.prototype, 'stopSprite').mockRejectedValue(new Error('no answer'));
    try {
      await expect(s.runner.run(bundle(), {})).rejects.toThrow('could not be stopped');
      expect(s.requests).toHaveLength(1);
    } finally {
      stop.mockRestore();
    }
    await s.runner.run(bundle(), {});
    expect(s.requests).toHaveLength(2);
    expect(s.fake.get(name).status).toBe('cold');
  });

  it('runs a few automations at once, and the rest when one is done', async () => {
    const s = await setup();
    const held = gate();
    let going = 0;
    const prepare = async () => {
      going++;
      await held.opened;
    };
    const ids = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
    const runs = ids.map((id) => s.runner.run(bundle(id), {}, { prepare }));
    await until(() => going === AUTOMATION_RUNS_AT_ONCE, 5000, 'the first ones going');
    await new Promise((r) => setTimeout(r, 200));
    expect(going).toBe(AUTOMATION_RUNS_AT_ONCE);
    // One still in line leaves it when it is stopped.
    const last = expect(runs[5]).rejects.toThrow('stopped: paused');
    await s.runner.stop('b6', 'paused');
    await last;
    held.open();
    await Promise.all(runs.slice(0, 5));
    expect(going).toBe(5);
  });

  it('holds a firing to every stop asked since it began, between its runs and while one shuts down', async () => {
    const s = await setup();
    // A new version's test run, then its real run: one firing, one mark.
    const since = s.runner.mark('a1');
    const prepare = async () => () => s.runner.stop('a1', 'its approval changed');
    expect(await code(s.runner.run(bundle(), {}, { since, prepare }))).toBe('ran');
    await expect(s.runner.run(bundle(), {}, { since })).rejects.toThrow('stopped: its approval changed');
    expect(s.requests).toHaveLength(1);
    // The next firing begins after it.
    const next = s.runner.mark('a1');
    expect(await code(s.runner.run(bundle(), {}, { since: next }))).toBe('ran');
    // Nothing going at all when it is asked.
    await s.runner.stop('a1', 'paused');
    await expect(s.runner.run(bundle(), {}, { since: next })).rejects.toThrow('stopped: paused');
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
  });

  it('leaves no Sprite behind when the automation is deleted during its first fork', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    const forking = gate();
    const let_ = gate();
    const fork = s.held().fork;
    const forkSprite = fork.forkSprite.bind(fork);
    fork.forkSprite = async (...args) => (forking.open(), await let_.opened, forkSprite(...args));
    const first = code(s.runner.run(bundle(), {}));
    await forking.opened;
    await s.runner.destroy('a1');
    let_.open();
    expect(await first).toBe('stopped');
    expect(s.fake.sprites.has(name)).toBe(false);
    expect(s.requests).toEqual([]);
    // Named again later, it starts afresh.
    expect(await code(s.runner.run(bundle(), {}))).toBe('ran');
  });

  it('the sweep leaves a run that started after it listed the Sprites', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    await s.runner.run(bundle(), {});
    s.fake.wake(s.fake.get(name)); // left running with no run behind it
    const started = gate();
    const end = gate();
    let first: Promise<string> | null = null;
    const api = s.held().api;
    const list = api.listSprites.bind(api);
    let swept = false;
    api.listSprites = async () => {
      const listed = await list();
      if (!swept) {
        swept = true;
        first = code(s.runner.run(bundle(), {}, { prepare: async () => (started.open(), await end.opened) }));
        await started.opened;
      }
      return listed;
    };
    await s.runner.sweep();
    expect(s.fake.get(name).status).toBe('running');
    end.open();
    expect(await first).toBe('ran');
  });

  it('a run that starts while the sweep is stopping its Sprite waits for the stop', async () => {
    const s = await setup();
    const name = automationSpriteName(STACK, 'a1');
    await s.runner.run(bundle(), {});
    s.fake.wake(s.fake.get(name));
    const stopping = gate();
    const let_ = gate();
    const api = s.held().api;
    const stop = api.stopSprite.bind(api);
    let held = false;
    api.stopSprite = async (...args) => {
      if (!held) {
        held = true;
        stopping.open();
        await let_.opened;
      }
      return stop(...args);
    };
    const sweeping = s.runner.sweep();
    await stopping.opened;
    let status = '';
    const run = code(s.runner.run(bundle(), {}, { prepare: async () => void (status = s.fake.get(name).status) }));
    await new Promise((r) => setTimeout(r, 50));
    expect(status).toBe('');
    let_.open();
    await sweeping;
    expect(await run).toBe('ran');
    expect(status).toBe('running');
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
