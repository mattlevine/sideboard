import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { saveEnvironmentPatch } from '../../store/env-vars.js';
import { convergeSpritesWorkspaces } from '../cli/deploy-sprites.js';
import type { SpritesMacDeps } from '../cli/sprites-mac.js';
import { LABELS } from '../fly/fly-workspaces.js';
import { MacCloudAgent } from '../mac-agent.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';
import { FakeFly } from '../testing/fake-fly.js';
import { startFakeGateway } from '../testing/fake-sprites-gateway.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { rekeyHandler } from '../testing/sprites-guest.js';
import { canary, startCloudStack, type CloudStack } from '../testing/cloud-stack.js';
import { startGatewayRoute } from '../workspace/gateway-route.js';
import { connectorsFor, connectorLaunchEnv } from './connectors.js';
import { projectLabel, stackLabel } from './naming.js';
import { parseSpritesEnv } from './serve-sprites.js';
import { mintOrgToken, SpritesHttp } from './sprites-http.js';
import { SpritesMetaStore } from './sprites-meta.js';
import { SpritesWorkspaceApi } from './sprites-workspaces.js';

/**
 * API keys as Sprites Connectors, wired end to end (SP-d, §21.23): the Mac's
 * approval puts the key in a connector, `deploy` builds the project's labeled
 * template and hands the host ids only, and a workspace of that project, made
 * by the host's own code from that env, gets the key injected at the gateway.
 */

const STACK = 'sbsp';
const ORG = 'matt-levine-454';
let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const macDeps = (server: FakeSpritesServer): SpritesMacDeps => ({
  flyLoginToken: async () => server.fake.flyLogin,
  mintOrgToken: (_fly, org, description) => mintOrgToken(server.fake.flyLogin, org, description, server.url),
  api: (t) => new SpritesHttp(t, server.url),
});

function sprites(server: FakeSpritesServer) {
  server.fake.onExec(rekeyHandler());
  server.fake.onExec((_s, argv) => (argv[0] === 'sh' && /sha256sum|base64 -d/.test(argv[2] ?? '') ? { exitCode: 0, stdout: 'template-ready\n', stderr: '' } : null));
}

describe('the Mac’s approval on Sprites (SP-d)', () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  afterEach(async () => {
    agent?.stop();
    agent = null;
    await stack?.close();
    stack = null;
  });

  it('an approved Anthropic key goes to a Sprites Connector and never to the host’s vault; a changed value rotates it on the next sync', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    sprites(server);
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-approve-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    writeStackConfig(defaultStackConfig({ name: STACK, release: '0.9.1', org: 'personal', spritesOrg: ORG }), dir);
    const first = canary();
    saveEnvironmentPatch({ ANTHROPIC_API_KEY: first, OTHER_TOKEN: canary() });
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), dir);
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir, spritesMac: macDeps(server) });
    await agent.start();
    const ids = agent.candidates().filter((c) => c.key === 'ANTHROPIC_API_KEY' || c.key === 'OTHER_TOKEN').map((c) => c.id);
    const approved = await agent.approve(ids);
    expect(approved).toMatchObject({ ok: true });
    expect(approved.message).toMatch(/1 key went to Sprites Connectors .*deploy --workspaces/);
    // The other key is pushed as before; the Anthropic key is not in the vault at all.
    expect(s.host.store.vault().items.map((i) => i.name)).toEqual(['OTHER_TOKEN']);
    expect(JSON.stringify(s.host.store.vault())).not.toContain(first);
    const [conn] = [...server.fake.connections.values()];
    expect([conn!.credential, conn!.accessPolicy.spriteLabels]).toEqual([first, [stackLabel(STACK)]]);
    const recorded = (readMacCloudState(dir).stack?.sprites as { connectors: Record<string, { kind: string; id: string }[]>; needsDeploy: boolean });
    expect(recorded.connectors['']).toMatchObject([{ kind: 'anthropic', id: conn!.id, key: 'ANTHROPIC_API_KEY' }]);
    expect(recorded.needsDeploy).toBe(true);
    expect(JSON.stringify(readMacCloudState(dir))).not.toContain(first);

    const second = canary();
    saveEnvironmentPatch({ ANTHROPIC_API_KEY: second });
    await agent.syncSecrets();
    expect(server.fake.connections.get(conn!.id)!.credential).toBe(second);
    expect(server.fake.connections.size).toBe(1);
    expect(JSON.stringify(s.host.store.vault())).not.toContain(second);
  });
});

describe('deploy with connectors (SP-d)', () => {
  it('builds each project’s labeled template, names it in the fork token, and gives the host ids only; each project’s workspace reaches its own key and the stack’s', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    sprites(server);
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-deploy-connect-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = defaultStackConfig({ name: STACK, release: '0.9.1', org: 'personal', spritesOrg: ORG });
    writeStackConfig(config, dir);
    // What approval recorded: a project key for /repo/a, and a stack-wide OpenAI key.
    const admin = new SpritesHttp(server.fake.orgToken(), server.url);
    const { connectProjectKey } = await import('./connectors.js');
    const upstream: { key: string | undefined; auth: string | undefined }[] = [];
    const up = http.createServer((req, res) => void (upstream.push({ key: req.headers['x-api-key'] as string | undefined, auth: req.headers.authorization }), res.writeHead(200).end('{}')));
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise((r) => up.close(() => r())));
    const base = `http://127.0.0.1:${(up.address() as AddressInfo).port}`;
    const a = await connectProjectKey(admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: 'SBX_CANARY_project_a', baseApiUrl: base });
    const all = await connectProjectKey(admin, { stack: STACK, project: '', kind: 'openai', credential: 'SBX_CANARY_stack', baseApiUrl: base });
    updateMacCloudState((st) => ({ ...st, stack: { sprites: { connectors: { '/repo/a': [{ kind: 'anthropic', id: a.id, key: 'ANTHROPIC_API_KEY', revision: 'r1' }], '': [{ kind: 'openai', id: all.id, key: 'OPENAI_API_KEY', revision: 'r1' }] }, needsDeploy: true } } }), dir);
    const fly = new FakeFly({});
    await fly.createApp({ name: 'sbsp-host', org: 'personal', network: 'sbsp-cloud' });
    await fly.createMachine('sbsp-host', { name: 'sbsp-host', region: 'iad', image: 'x', env: {}, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, mount: { volume: 'v', path: '/data' }, metadata: { 'sideboard-stack': 'sbsp', 'sideboard-role': 'host' }, services: [], restart: 'always' });
    const deps = { fly, relay: { origin: '', relayUrl: '', accountToken: '' }, resolveImage: async () => '', dir, out: () => {}, sprites: { ...macDeps(server), bundle: async () => Buffer.from('bundle'), exposeRoute: async () => 'sbsp-host.fly.dev' } };
    await convergeSpritesWorkspaces(deps as never, config);
    expect((readMacCloudState(dir).stack?.sprites as { needsDeploy: boolean }).needsDeploy).toBe(false);

    // The host's side, from exactly what deploy set: its env parsed by the host's parser, its pool's Sprites API.
    const secrets = fly.secretHistory.at(-1)!;
    expect(JSON.stringify(secrets)).not.toMatch(/SBX_CANARY/);
    const env = parseSpritesEnv(secrets.SIDEBOARD_CLOUD_SPRITES)!;
    expect(Object.keys(env.projectTemplates)).toEqual(['/repo/a']);
    const compute = new SpritesWorkspaceApi({ stack: STACK, release: env.release, templateCheckpoint: env.templateCheckpoint, projectTemplates: env.projectTemplates, host: new SpritesHttp(secrets.SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN!, server.url), fork: new SpritesHttp(secrets.SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN!, server.url), meta: new SpritesMetaStore(null), hooks: { onBoot: () => {}, onInvalidate: () => {} }, pollMs: 1 });
    const make = async (project: string, op: string) => (await compute.createWorkspaceMachine('', { name: '', region: 'iad', image: '', guest: { cpuKind: 'shared', cpus: 1, memoryMb: 1 }, volumeId: '', files: [], metadata: { [LABELS.project]: project, [LABELS.op]: op, [LABELS.workspace]: `ws_${op}xxxxxxxx` }, env: {} })).id;
    const wsA = await make('/repo/a', 'op1');
    const wsB = await make('/repo/b', 'op2');
    expect(server.fake.get(wsA).labels).toEqual([stackLabel(STACK), projectLabel(STACK, '/repo/a')]);
    expect(server.fake.get(wsB).labels).toEqual([stackLabel(STACK)]);
    // Each workspace's agent, through sbgw's route (its gateway list from the host's config) to its own gateway.
    const call = async (sprite: string, project: string, kind: 'anthropic' | 'openai') => {
      const list = env.config.connectors?.[project] ?? env.config.connectors?.[''] ?? [];
      const gw = await startFakeGateway(server.fake, sprite);
      cleanup.push(() => gw.close());
      const route = await startGatewayRoute({ allowed: () => new Set(list), upstream: { host: '127.0.0.1', port: gw.port } }, { host: '127.0.0.1', port: 0 });
      cleanup.push(() => route.close());
      const c = connectorsFor(env.connectors, project).find((x) => x.kind === kind);
      if (!c) return 'no connector';
      const url = new URL(connectorLaunchEnv([c]).env[kind === 'anthropic' ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL']!);
      return (await fetch(`http://127.0.0.1:${route.port}${url.pathname}/x`)).status;
    };
    expect(await call(wsA, '/repo/a', 'anthropic')).toBe(200);
    expect(await call(wsA, '/repo/a', 'openai')).toBe(200);
    expect(await call(wsB, '/repo/b', 'openai')).toBe(200);
    expect(await call(wsB, '/repo/b', 'anthropic')).toBe('no connector');
    expect(upstream.map((u) => u.key ?? u.auth)).toEqual(['SBX_CANARY_project_a', 'Bearer SBX_CANARY_stack', 'Bearer SBX_CANARY_stack']);
  });
});
