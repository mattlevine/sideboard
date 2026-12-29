import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hostAccessDescription, hostBundleImage, memoryBirthRecord, orgSession, SpritesHostFly } from '../sprites/host-fly.js';
import { HOST_ENV_PATH } from '../sprites/host-sprite.js';
import { automationLabel, automationTemplateName } from '../sprites/naming.js';
import { parseSpritesEnv } from '../sprites/serve-sprites.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { defaultStackConfig, formatStackConfig, parseStackConfig, writeStackConfig } from '../stack-config.js';
import { readMacCloudState } from '../mac-state.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { rekeyHandler } from '../testing/sprites-guest.js';
import { hostGuest } from '../testing/sprites-host-guest.js';
import { automationStatus } from './automation-status.js';
import { macVercelVersion } from './deploy-automations.js';
import { convergeSpritesWorkspaces } from './deploy-sprites.js';

/** `deploy` builds nothing for automations until the host lists them (docs/system/cloud-automations-sandbox.md). */

const ORG = 'matt-levine-454';
let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function deployed(sprites: Record<string, unknown> = {}, setupFails = false) {
  const server: FakeSpritesServer = await startFakeSprites();
  cleanup.push(() => server.close());
  server.fake.onExec(rekeyHandler());
  const setups: string[] = [];
  server.fake.onExec((s, argv) => {
    const script = argv[0] === 'sh' ? (argv[2] ?? '') : '';
    if (script.includes('automation-template-ready')) return (setups.push(s.name), setupFails ? { exitCode: 1, stdout: '', stderr: 'installing the Vercel CLI failed' } : { exitCode: 0, stdout: 'automation-template-ready\n', stderr: '' });
    return /sha256sum|base64 -d/.test(script) && !/host-ready|env-ready|sideboard-cloud-host/.test(script) ? { exitCode: 0, stdout: 'template-ready\n', stderr: '' } : null;
  });
  server.fake.onExec(hostGuest());
  const dir = mkdtempSync(join(tmpdir(), 'sbsp-auto-deploy-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const config = defaultStackConfig({ name: 'sbsp', release: '0.9.1', org: 'personal', spritesOrg: ORG });
  writeStackConfig(config, dir);
  const bundle = Buffer.from('host bundle');
  const fly = new SpritesHostFly({ stack: 'sbsp', flyOrg: 'personal', spendLimitCents: 2000, spritesOrg: ORG, birth: memoryBirthRecord(), admin: async () => orgSession(async (d) => server.fake.orgToken(d), (t) => new SpritesHttp(t, server.url), hostAccessDescription('sbsp')), hostBundle: async () => bundle });
  cleanup.push(() => fly.close());
  await fly.createApp({ name: 'sbsp-host', org: 'personal', network: 'sbsp-cloud' });
  await fly.createMachine('sbsp-host', { name: 'sbsp-host', region: 'iad', image: hostBundleImage(bundle), env: { SIDEBOARD_CLOUD_LABEL: 'sbsp' }, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, mount: { volume: 'host_data', path: '/data' }, metadata: { 'sideboard-stack': 'sbsp', 'sideboard-role': 'host', 'sideboard-release': '0.9.1' }, services: [], restart: 'always' });
  const { mintOrgToken } = await import('../sprites/sprites-http.js');
  const out: string[] = [];
  const deps = {
    fly,
    relay: { origin: '', relayUrl: '', accountToken: '' },
    resolveImage: async () => '',
    dir,
    out: (line: string) => out.push(line),
    sprites: {
      flyLoginToken: async () => server.fake.flyLogin,
      mintOrgToken: (_fly: string, _org: string, description: string) => mintOrgToken(server.fake.flyLogin, ORG, description, server.url),
      api: (t: string) => new SpritesHttp(t, server.url),
      bundle: async () => Buffer.from('bundle'),
      ...sprites,
    },
  };
  await convergeSpritesWorkspaces(deps as never, config);
  /** What `sideboard cloud status` would say of this Mac's record. */
  const said = () => automationStatus(config, readMacCloudState(dir).stack?.sprites as Parameters<typeof automationStatus>[1], '0.9.1');
  const env = () => JSON.parse(server.fake.get('sbsp-host').disk.get(HOST_ENV_PATH)!) as { env: Record<string, string>; secrets: Record<string, string> };
  return { server, setups, env, out, config, said };
}

describe('deploy and cloud automations', () => {
  it('builds no template and mints no token for a release that does not list them', async () => {
    const d = await deployed({ hostLists: () => [] });
    expect([...d.server.fake.sprites.keys()].filter((n) => n.endsWith('-auto'))).toEqual([]);
    expect(d.env().secrets.SIDEBOARD_CLOUD_SPRITES_AUTOMATION_TOKEN).toBeUndefined();
    expect(JSON.parse(d.env().secrets.SIDEBOARD_CLOUD_SPRITES ?? d.env().env.SIDEBOARD_CLOUD_SPRITES!).automations).toBeUndefined();
    expect(d.said()).toEqual({ setUp: false, why: expect.stringContaining('this release does not run them.') });
  });

  it('makes a template with its own label, a token of its own and the budget, which the host reads', async () => {
    const d = await deployed({ vercelVersion: async () => '59.10.0' });
    const template = automationTemplateName('sbsp', '0.9.1');
    expect(d.setups).toEqual([template]);
    const sprite = d.server.fake.get(template);
    expect(sprite.labels).toEqual([automationLabel('sbsp')]);
    expect(sprite.policy).toEqual([{ action: 'deny', domain: '*' }]);
    expect(sprite.checkpoints.map((c) => c.comment)).toEqual(['release 0.9.1 vercel 59.10.0']);
    const token = d.env().secrets.SIDEBOARD_CLOUD_SPRITES_AUTOMATION_TOKEN!;
    const spec = [...d.server.fake.tokens.values()].find((t) => t.token === token)!.spec!;
    expect(spec.namePrefix).toBe('sbsp-ws-a-');
    const raw = d.env().secrets.SIDEBOARD_CLOUD_SPRITES ?? d.env().env.SIDEBOARD_CLOUD_SPRITES!;
    expect(parseSpritesEnv(raw)!.automations).toEqual({ template, checkpoint: 'v1', maxMonthlyCents: 2000, maxSpriteCents: 2000 });
    expect(d.said()).toEqual({ setUp: true, why: null });
  });

  it('deploys the workspaces anyway when the automation template fails, and says so', async () => {
    const d = await deployed({ vercelVersion: async () => '59.10.0' }, true);
    expect(d.out.join('\n')).toContain('Cloud automations were not set up, so they will not run until another deploy succeeds: the automation template setup failed: installing the Vercel CLI failed');
    const secrets = d.env().secrets;
    expect(secrets.SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN).toBeTruthy();
    expect(secrets.SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN).toBeTruthy();
    expect(secrets.SIDEBOARD_CLOUD_SPRITES_AUTOMATION_TOKEN).toBeUndefined();
    const template = d.server.fake.get(automationTemplateName('sbsp', '0.9.1'));
    expect([template.status, template.checkpoints]).toEqual(['cold', []]);
    expect(JSON.parse(secrets.SIDEBOARD_CLOUD_SPRITES ?? d.env().env.SIDEBOARD_CLOUD_SPRITES!).automations).toBeUndefined();
    expect(d.said().why).toContain('The last deploy could not set them up: the automation template setup failed');
  });

  it('gives the other reasons a host has no automations', () => {
    const config = defaultStackConfig({ name: 'matt', release: '1.0.0', org: 'o', spritesOrg: ORG });
    const why = (over: Parameters<typeof automationStatus>[1], host = '1.0.0', c = config) => automationStatus(c, over, host).why;
    expect(why({})).toContain('not deployed');
    expect(why({ root: 'r' })).toContain('a release without them');
    expect(why({ root: 'r', lockedAt: 1 })).toBe('This cloud is locked.');
    expect(why({ root: 'r', automations: { release: '0.9.9' } })).toContain('set up for 0.9.9 and the cloud host runs 1.0.0');
    expect(why({}, '1.0.0', { ...config, workspaces: { ...config.workspaces, provider: 'machines' as const } })).toContain('Fly Machines');
  });

  it('keeps the automation budget in stack.toml only when it is not the default', () => {
    const config = defaultStackConfig({ name: 'matt', release: '1.0.0', org: 'o' });
    const text = formatStackConfig(config);
    expect(text).not.toContain('max_automation_monthly_cents');
    expect(parseStackConfig(text).limits.maxAutomationMonthlyCents).toBe(2000);
    const raised = formatStackConfig({ ...config, limits: { ...config.limits, maxAutomationMonthlyCents: 4000 } });
    expect(parseStackConfig(raised).limits.maxAutomationMonthlyCents).toBe(4000);
  });

  it('takes the Vercel CLI version this Mac has', () => {
    expect(macVercelVersion(() => 'Vercel CLI 59.10.0\n59.10.0\n')).toBe('59.10.0');
    expect(macVercelVersion(() => 'not installed')).toBeNull();
    expect(macVercelVersion(() => { throw new Error('ENOENT'); })).toBeNull();
  });
});
