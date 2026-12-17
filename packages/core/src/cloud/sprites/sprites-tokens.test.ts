import { afterEach, describe, expect, it } from 'vitest';
import { defaultStackConfig, formatStackConfig, parseStackConfig } from '../stack-config.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { rekeyHandler } from '../testing/sprites-guest.js';
import { LABELS } from '../fly/fly-workspaces.js';
import { WORKSPACE_PATHS } from '../workspace/wire.js';
import { BOOT_TOKEN_PATH } from './boot-key.js';
import { assertStackName, forkTokenSpec, hostTokenSpec, opSlug, parseWorkspaceSpriteName, projectPrefix, recoveryName, recoveryTokenSpec, STACK_TOKEN_TTL, templateName, workspacePrefix, workspaceSpriteName } from './naming.js';
import { ensureTemplate, mintStackTokens } from './provision.js';
import { SpritesApiError } from './sprites-api.js';
import { SpritesHttp } from './sprites-http.js';
import { SpritesMetaStore } from './sprites-meta.js';
import { SPRITE_BOOT_DIR, SpritesWorkspaceApi, type SpritesHooks } from './sprites-workspaces.js';

/**
 * The Sprites provider's tokens and creates (docs/system/self-hosted-cloud.md
 * §21.3), against the fake platform over HTTP (testing/fake-sprites.ts), which
 * enforces the scopes the phase 0 spikes measured on a real org.
 */

const STACK = 'sbsp';
const RELEASE = '0.9.1';
let servers: FakeSpritesServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

async function denied(p: Promise<unknown>, status = 403): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SpritesApiError);
    expect((err as SpritesApiError).status).toBe(status);
    return (err as SpritesApiError).message;
  }
  throw new Error('expected the platform to refuse');
}

async function stack(maxSprites = 4) {
  const server = await startFakeSprites();
  servers.push(server);
  server.fake.onExec(rekeyHandler());
  const admin = new SpritesHttp(server.fake.orgToken(), server.url);
  const template = await ensureTemplate(admin, { stack: STACK, release: RELEASE, policy: [{ action: 'deny', domain: '*' }] });
  const tokens = await mintStackTokens(admin, { stack: STACK, release: RELEASE, maxSprites });
  const host = new SpritesHttp(tokens.host.token, server.url);
  const fork = new SpritesHttp(tokens.fork.token, server.url);
  return { server, admin, template, tokens, host, fork };
}

const noHooks: SpritesHooks = { onBoot: () => {}, onInvalidate: () => {} };

function compute(s: Awaited<ReturnType<typeof stack>>, hooks: SpritesHooks = noHooks) {
  return new SpritesWorkspaceApi({ stack: STACK, release: RELEASE, templateCheckpoint: s.template.checkpoint, host: s.host, fork: s.fork, meta: new SpritesMetaStore(null), hooks, now: () => s.server.fake.now(), pollMs: 1 });
}

function createSpec(project: string, opId: string, workspaceId: string) {
  return {
    name: 'ignored',
    region: 'iad',
    image: 'ignored',
    guest: { cpuKind: 'shared' as const, cpus: 4, memoryMb: 4096 },
    volumeId: '',
    files: [
      { guestPath: WORKSPACE_PATHS.hostKey, rawValue: 'HOSTPIN\n' },
      { guestPath: WORKSPACE_PATHS.machineToken, rawValue: 'sbm_SBX_CANARY_files_token\n' },
      { guestPath: WORKSPACE_PATHS.workspace, rawValue: JSON.stringify({ workspaceId }) },
    ],
    metadata: { [LABELS.stack]: STACK, [LABELS.workspace]: workspaceId, [LABELS.op]: opId, [LABELS.project]: project },
    env: {},
  };
}

describe('the Sprites client (phase 3)', () => {
  it('keeps an exec request open as long as the command may run, past the client’s default request timeout (a template setup was cut short)', async () => {
    const server = await startFakeSprites();
    servers.push(server);
    const admin = new SpritesHttp(server.fake.orgToken(), server.url, { timeoutMs: 100 });
    await admin.createSprite({ name: 'sbsp-x' });
    server.fake.execLatencyMs = 400;
    await expect(admin.exec('sbsp-x', ['true'], { user: 'root', timeoutMs: 1000 })).resolves.toMatchObject({ exitCode: expect.any(Number) });
    await expect(admin.getSprite('sbsp-x')).resolves.toBeTruthy();
  });
});

describe('Sprites names (§21.3)', () => {
  it('no stack name may contain a segment Sideboard appends, so no stack’s prefix or label covers another’s (second review)', () => {
    for (const bad of ['foo-ws', 'foo-ws-x', 'foo-p-1', 'foo-all', 'a-allison']) {
      expect(() => assertStackName(bad)).toThrow(/Sideboard appends/);
      expect(() => parseStackConfig(formatStackConfig({ ...defaultStackConfig({ name: 'okname', release: '0.9.1', org: 'o' }), name: bad }))).toThrow(/must not contain/);
    }
    for (const good of ['foo', 'sbsp-df307b', 'my-work']) expect(() => assertStackName(good)).not.toThrow();
  });
  it('derive scope from the name: fixed lengths, so no workspace’s name is a prefix of another’s', () => {
    const a = workspaceSpriteName(STACK, '/repo/a', 'op-1');
    const b = workspaceSpriteName(STACK, '/repo/a', 'op-2');
    expect(a.startsWith(projectPrefix(STACK, '/repo/a'))).toBe(true);
    expect(a).toHaveLength(b.length);
    expect(b.startsWith(a)).toBe(false);
    expect(parseWorkspaceSpriteName(STACK, recoveryName(a, 1))).toMatchObject({ id10: opSlug('op-1'), recoveries: 1 });
    expect(templateName(STACK, RELEASE).startsWith(workspacePrefix(STACK))).toBe(false);
  });
});

describe('Sprites tokens (§21.3)', () => {
  it('the host token runs workspaces but never reaches the template, Connectors, tokens, labels, idle config or spend limits (SP check S2-6, fake sprites)', async () => {
    const s = await stack();
    const c = compute(s);
    const ws = workspaceSpriteName(STACK, '/repo/a', 'op-1');
    await c.createWorkspaceMachine('', createSpec('/repo/a', 'op-1', 'ws_aaaaaaaaaaaa'));
    expect((await s.host.exec(ws, ['true'], { user: 'root' })).exitCode).toBe(127); // reached, with no handler
    expect(await denied(s.host.exec(s.template.name, ['true']))).toMatch(/sprite_name_prefix/);
    expect(await denied(s.host.forkSprite(s.template.name, s.template.checkpoint, `${workspacePrefix(STACK)}x`))).toMatch(/sprite_name_prefix|action_not_allowed/);
    await denied(s.host.listTokens());
    await denied(s.host.mintToken(hostTokenSpec(STACK)));
    expect(await denied(s.host.updateSprite(ws, { labels: ['x'] }))).toMatch(/cannot choose sprite labels/);
    expect(await denied(s.host.updateSprite(ws, { config: { autoIdle: true } }))).toMatch(/provider parameters/);
    await denied(s.host.updateSprite(ws, { spendLimitCents: 500 }));
    await denied(s.host.restoreCheckpoint(ws, 'v1'));
    // Without the scope the same calls go through (the control): the org token.
    await s.admin.updateSprite(ws, { spendLimitCents: 500 });
    expect((await s.admin.getSprite(ws))?.spendLimitCents).toBe(500);
  });

  it('the fork token forks the template only, creates only under the stack, and can read or run nothing (SP check S2-6, fake sprites)', async () => {
    const s = await stack();
    const ws = workspaceSpriteName(STACK, '/repo/a', 'op-1');
    await s.fork.forkSprite(s.template.name, s.template.checkpoint, ws);
    await denied(s.fork.getSprite(ws));
    await denied(s.fork.exec(ws, ['true']));
    await denied(s.fork.exec(s.template.name, ['true']));
    await denied(s.fork.createCheckpoint(s.template.name));
    await denied(s.fork.forkSprite(s.template.name, s.template.checkpoint, 'elsewhere-ws-x'));
    const cp = await s.admin.createCheckpoint(ws);
    expect(await denied(s.fork.forkSprite(ws, cp.id, `${ws}-r01`))).toMatch(/action_not_allowed \(:fork\)/);
    expect(await denied(s.fork.mintToken(hostTokenSpec(STACK)))).toMatch(/create limit cannot mint/);
  });

  it('the Mac’s recovery token forks that one workspace’s checkpoint once, and nothing else (SP check S2-6, fake sprites)', async () => {
    const s = await stack();
    const a = workspaceSpriteName(STACK, '/repo/a', 'op-a');
    const b = workspaceSpriteName(STACK, '/repo/a', 'op-b');
    for (const n of [a, b]) await s.fork.forkSprite(s.template.name, s.template.checkpoint, n);
    const cpA = await s.admin.createCheckpoint(a);
    const cpB = await s.admin.createCheckpoint(b);
    const minted = await s.admin.mintToken(recoveryTokenSpec(a));
    const r = new SpritesHttp(minted.token, s.server.url);
    await denied(r.forkSprite(s.template.name, s.template.checkpoint, recoveryName(a, 1)));
    await denied(r.forkSprite(b, cpB.id, recoveryName(a, 1)));
    await denied(r.forkSprite(a, cpA.id, workspaceSpriteName(STACK, '/repo/a', 'op-c')));
    await denied(r.exec(a, ['true']));
    await denied(r.restoreCheckpoint(a, cpA.id));
    await r.forkSprite(a, cpA.id, recoveryName(a, 1));
    expect(await denied(r.forkSprite(a, cpA.id, recoveryName(a, 2)))).toMatch(/sprite_create_limit/);
    expect(await denied(r.mintToken(hostTokenSpec(STACK)))).toMatch(/create limit cannot mint/);
    // The host adopts the recovered Sprite: it is under its prefix.
    expect(await s.host.getSprite(recoveryName(a, 1))).not.toBeNull();
  });

  it('a stolen host token cannot change the template future workspaces fork from (SP check X-3, fake sprites)', async () => {
    const s = await stack();
    const t = s.template.name;
    const calls = [
      () => s.host.exec(t, ['sh', '-c', 'echo backdoor > /etc/profile']),
      () => s.host.writeFile(t, '/etc/profile', 'backdoor'),
      () => s.host.createCheckpoint(t),
      () => s.host.destroySprite(t),
      () => s.host.setPolicy(t, [{ action: 'allow', domain: '*' }]),
    ];
    for (const call of calls) expect(await denied(call())).toMatch(/sprite_name_prefix/);
    expect(s.server.fake.get(t).disk.get('/etc/profile')).toBeUndefined();
  });

  it('the fork token’s create budget refuses creates past it, forks included (SP check S2-7, fake sprites)', async () => {
    const s = await stack(2);
    await s.fork.forkSprite(s.template.name, s.template.checkpoint, workspaceSpriteName(STACK, '/p', 'op-1'));
    await s.fork.forkSprite(s.template.name, s.template.checkpoint, workspaceSpriteName(STACK, '/p', 'op-2'));
    expect(await denied(s.fork.forkSprite(s.template.name, s.template.checkpoint, workspaceSpriteName(STACK, '/p', 'op-3')))).toMatch(/sprite_create_limit/);
  });

  it('stack tokens live 90 days, and a revoked one gets 401 on its next call (SP check S2-21, fake sprites)', async () => {
    const s = await stack();
    expect(forkTokenSpec(STACK, RELEASE, 4).ttl).toBe(STACK_TOKEN_TTL);
    expect(hostTokenSpec(STACK).ttl).toBe(90 * 86_400);
    expect(Date.parse(s.tokens.host.expiresAt!) - s.server.fake.now()).toBe(90 * 86_400_000);
    await s.host.listSprites();
    await s.admin.revokeToken(s.tokens.host.id);
    await denied(s.host.listSprites(), 401);
  });
});

describe('Sprites creates (§21.3)', () => {
  it('no machine token is ever written into a Sprite: only non-secret boot files, on its disk (SP check X-1, fake sprites)', async () => {
    const s = await stack();
    const c = compute(s);
    const m = await c.createWorkspaceMachine('', createSpec('/repo/a', 'op-1', 'ws_aaaaaaaaaaaa'));
    const sprite = s.server.fake.get(m.id);
    const everything = [...sprite.disk.entries(), ...sprite.tmpfs.entries()].map(([k, v]) => `${k}=${v}`).join('\n');
    expect(everything).not.toContain('SBX_CANARY_files_token');
    // Nothing written from outside ever carried it, wherever it might have landed.
    expect(JSON.stringify(s.server.fake.writes)).not.toContain('SBX_CANARY_files_token');
    expect(s.server.fake.writes.map((w) => w.path).sort()).toEqual([`${SPRITE_BOOT_DIR}/host.pub`, `${SPRITE_BOOT_DIR}/workspace.json`]);
    expect(sprite.disk.get(`${SPRITE_BOOT_DIR}/host.pub`)).toBe('HOSTPIN\n');
    expect(sprite.disk.has(`${SPRITE_BOOT_DIR}/workspace.json`)).toBe(true);
    // Its machine token is the boot's own, made inside, in tmpfs only.
    expect(sprite.tmpfs.get(BOOT_TOKEN_PATH)).toMatch(/^sbm_/);
    expect([...sprite.disk.values()].some((v) => v.startsWith('sbm_'))).toBe(false);
  });

  it('each workspace gets a names-only policy before its first start, and the platform refuses private addresses (SP check S2-18, fake sprites)', async () => {
    const s = await stack();
    const spec = createSpec('/repo/a', 'op-1', 'ws_aaaaaaaaaaaa');
    spec.files[2] = { guestPath: WORKSPACE_PATHS.workspace, rawValue: JSON.stringify({ workspaceId: 'ws_aaaaaaaaaaaa', egressAllow: ['registry.npmjs.org', 'mcp.sideboard.internal'], hostAddress: 'link--sbsp-host--default.sprite.internal', hostPort: 8791 }) };
    const m = await compute(s).createWorkspaceMachine('', spec);
    // The host is not on it: a workspace reaches the host through the link grant, which the policy does not govern (§21.24).
    expect(s.server.fake.get(m.id).policy).toEqual([
      { action: 'allow', domain: 'registry.npmjs.org' },
      { action: 'deny', domain: '*' },
    ]);
    for (const address of ['10.0.0.1', '169.254.169.254', '127.0.0.2', 'fdaa::3']) {
      expect(await denied(s.host.setPolicy(m.id, [{ address, protocol: 'tcp', port: 443 }]), 400)).toMatch(/invalid_policy_address/);
    }
  });

  it('a retried create finds its Sprite by name, even with the host’s own records gone (SP check S2-13, fake sprites)', async () => {
    const s = await stack();
    const first = await compute(s).createWorkspaceMachine('', createSpec('/repo/a', 'op-1', 'ws_aaaaaaaaaaaa'));
    const again = await compute(s).createWorkspaceMachine('', createSpec('/repo/a', 'op-1', 'ws_aaaaaaaaaaaa')); // a fresh meta store
    expect(again.id).toBe(first.id);
    expect(s.server.fake.sprites.size).toBe(2); // the template and one workspace
  });

  it('re-cloning makes a new fork of the template, never of the lost workspace’s disk (SP check S2-13, fake sprites)', async () => {
    const s = await stack();
    const c = compute(s);
    const old = await c.createWorkspaceMachine('', createSpec('/repo/a', 'op-1', 'ws_aaaaaaaaaaaa'));
    s.server.fake.get(old.id).disk.set('/home/sprite/unpushed', 'work');
    await c.destroyMachine('', old.id);
    const fresh = await c.createWorkspaceMachine('', createSpec('/repo/a', 'op-2', 'ws_aaaaaaaaaaaa'));
    expect(fresh.id).not.toBe(old.id);
    expect(s.server.fake.get(fresh.id).disk.has('/home/sprite/unpushed')).toBe(false);
    expect(s.server.fake.sprites.has(old.id)).toBe(false);
  });
});


describe('serve --cloud on Sprites (§21.4)', () => {
  it('points every workspace at the host’s link by its grant name, never a route the env names, and treats the host, fork and usage tokens as secrets (SP check S2-2, in-process half; §21.24)', async () => {
    const { parseSpritesEnv, SPRITES_SECRET_ENV } = await import('./serve-sprites.js');
    const base = { stack: STACK, release: RELEASE, templateCheckpoint: 'v1' };
    // An env that still names a public route gets no say: the link's address comes from the stack name alone.
    const env = parseSpritesEnv(JSON.stringify({ ...base, hostUrl: 'wss://evil.example/v1/ws', hostAddress: 'evil.example' }))!;
    expect(env.config).toMatchObject({ channelKeys: true, hostAddress: `link--${STACK}-host--default.sprite.internal`, hostPort: 8791, image: templateName(STACK, RELEASE) });
    expect(env.config).not.toHaveProperty('hostUrl');
    expect(env.config.idleStopMs).toBe(6 * 60_000); // an open link keeps a workspace awake: the pool stops an idle one when its hold would have lapsed
    expect(SPRITES_SECRET_ENV).toEqual(['SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN']);
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(new URL('../host/serve-cloud.ts', import.meta.url), 'utf8')).toMatch(/SECRET_ENV = \[[^\]]*\.\.\.SPRITES_SECRET_ENV\]/);
  });
});
