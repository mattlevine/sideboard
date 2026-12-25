import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedStore } from '../agents/registered-mcp-fixtures.js';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { listMcpServers, saveMcpServer } from '../store/mcp-servers.js';
import type { PushItem } from './client/client-flows.js';
import { carriesFlyToken, isFlyCredential, isGithubCredential, isWithheldFromCloud, leftOutNote, withheldMcpReason, withholdFromEnvFile } from './github/credentials.js';
import { MacCloudAgent } from './mac-agent.js';
import { mcpLeftOutReason } from './mac-mcp.js';
import { updateMacCloudState } from './mac-state.js';
import { canary, startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { startGithubEnv, type GithubEnv } from './testing/github-env.js';

/**
 * The decision of 2026-12-24 (docs/system/self-hosted-cloud.md §2.5, §25.5):
 * no GitHub token, and no Fly or Sprites token, goes to a cloud workspace, by
 * name or by the shape of its value, on every route key material takes there.
 * Every token here is a made-up marker.
 */

const tail = () => 'MARKER0123456789abcdef0123456789';
const GITHUB = { ghp: `ghp_${tail()}`, pat: `github_pat_${tail()}`, gho: `gho_${tail()}` };
const FLY = { fm2: `fm2_${tail()}`, fm1: `fm1_${tail()}`, v1: `FlyV1 fm2_${tail()}` };

describe('what counts as a GitHub, Fly or Sprites token', () => {
  it('by name', () => {
    for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_PAT', 'GITHUB_PAT_WORK', 'gh_token', 'MY_GITHUB_TOKEN', 'GITHUB_API_KEY', 'GITHUB_TOKEN_STAGING', 'CI_GH_PAT']) expect(isGithubCredential(name, 'x'), name).toBe(true);
    for (const name of ['FLY_API_TOKEN', 'FLY_ACCESS_TOKEN', 'SPRITES_TOKEN', 'SPRITE_TOKEN', 'SPRITES_API_TOKEN', 'SIDEBOARD_CLOUD_FLY_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN', 'FLY_API_TOKEN_STAGING', 'MY_FLY_TOKEN', 'FLY_API_KEY', 'MY_SPRITES_API_KEY', 'prod_fly_token']) {
      expect(isFlyCredential(name, 'x'), name).toBe(true);
      expect(isWithheldFromCloud(name, 'x'), name).toBe(true);
    }
  });

  it('by the shape of the value, under any name', () => {
    for (const value of Object.values(GITHUB)) expect(isWithheldFromCloud('REGISTRY_AUTH', value), value.slice(0, 6)).toBe(true);
    for (const value of Object.values(FLY)) expect(isWithheldFromCloud('REGISTRY_AUTH', value), value.slice(0, 6)).toBe(true);
    expect(isWithheldFromCloud('UPSTREAM', `https://x-access-token:${GITHUB.gho}@github.com/o/r.git`)).toBe(true);
    expect(isWithheldFromCloud('NETRC', `machine api.fly.io password ${FLY.fm2}`)).toBe(true);
  });

  it('not for the rest of what a project holds', () => {
    for (const [name, value] of [
      ['ANTHROPIC_API_KEY', 'sk-ant-api03-x'],
      ['OPENAI_API_KEY', 'sk-proj-x'],
      ['FLY_REGION', 'sjc'],
      ['FLY_APP_NAME', 'my-app'],
      ['SPRITE_NAME', 'my-sprite'],
      ['GITHUB_PATH', '/usr/bin'],
      ['GITHUB_REPOSITORY', 'owner/repo'],
      ['STRIPE_TOKEN', 'sk_test_x'],
      ['FLYWAY_TOKEN', 'x'],
      ['FLY_API_URL', 'https://api.fly.io'],
      ['GITHUB_API_URL', 'https://api.github.com'],
      ['GITHUB_ACTIONS', 'true'],
      ['SPRITE_SHEET_PATH', 'a.png'],
      ['API_KEY', 'x'],
      ['NOTE', 'fm3_is_not_a_fly_token and fly_v1 neither'],
      ['README', 'see fm2_config, fo1_style and FlyV1 compatible'],
    ] as const) {
      expect(isWithheldFromCloud(name, value), name).toBe(false);
    }
    expect(carriesFlyToken('the fly token format is FlyV1')).toBe(false);
  });

  it('by shape: the prefixes Fly uses, and only at the length of a real token', () => {
    for (const prefix of ['fm1_', 'fm2_', 'fm2r_', 'fm1a_', 'fo1_']) {
      expect(carriesFlyToken(`${prefix}${tail()}`), prefix).toBe(true);
      expect(carriesFlyToken(`${prefix}short`), `${prefix} short`).toBe(false);
    }
    expect(carriesFlyToken(`FlyV1 fm2_${tail()},fm2_${tail()}`)).toBe(true);
    expect(carriesFlyToken(`Authorization: FlyV1 ${tail()}`)).toBe(true);
    for (const prose of ['FlyV1 compatible', 'FlyV1', 'see fm2_config', 'fm2_ alone', 'fo1_style']) expect(carriesFlyToken(prose), prose).toBe(false);
  });

  it('names only, in the note', () => {
    expect(leftOutNote([])).toBe('');
    const note = leftOutNote(['GH_TOKEN', 'FLY_API_TOKEN', 'GH_TOKEN']);
    expect(note).toContain('GH_TOKEN, FLY_API_TOKEN.');
  });
});

describe('route: a .env file', () => {
  it('drops each line that is or holds a token, keeps the rest as it was, and names only the keys', () => {
    const file = [
      '# the project',
      'DATABASE_URL=postgres://localhost/app',
      `GH_TOKEN=${GITHUB.ghp}`,
      `export GITHUB_TOKEN="${GITHUB.pat}"`,
      'FLY_API_TOKEN=plain-looking-value',
      `REGISTRY_AUTH=${FLY.v1}`,
      `machine github.com login x password ${GITHUB.gho}`,
      'ANTHROPIC_API_KEY=sk-ant-api03-keep',
      '',
    ].join('\n');
    const out = withholdFromEnvFile(file);
    expect(out.text).toBe(['# the project', 'DATABASE_URL=postgres://localhost/app', 'ANTHROPIC_API_KEY=sk-ant-api03-keep', ''].join('\n'));
    expect(out.left).toEqual(['GH_TOKEN', 'GITHUB_TOKEN', 'FLY_API_TOKEN', 'REGISTRY_AUTH', 'line 7']);
    expect(JSON.stringify(out.left)).not.toMatch(/MARKER|ghp_|fm2_|FlyV1/);
  });

  it('reads CRLF files, keeping their line endings', () => {
    const file = ['A=1', `GH_TOKEN=${GITHUB.ghp}`, 'FLY_API_TOKEN=plain', 'B=2', ''].join('\r\n');
    expect(withholdFromEnvFile(file)).toEqual({ text: 'A=1\r\nB=2\r\n', left: ['GH_TOKEN', 'FLY_API_TOKEN'] });
  });

  it('takes the whole of a quoted value that runs over lines, in either direction', () => {
    const file = ['A=1', 'FLY_API_TOKEN="line one', 'line two', 'line three"', 'B=2', `NOTES="first`, `then ${FLY.fm2}`, `end"`, "KEEP='two", "lines'", 'C=3', ''].join('\n');
    const out = withholdFromEnvFile(file);
    expect(out.text).toBe(['A=1', 'B=2', "KEEP='two", "lines'", 'C=3', ''].join('\n'));
    expect(out.left).toEqual(['FLY_API_TOKEN', 'NOTES']);
    // An escaped quote does not close it (CRLF too): the token two lines down is still in X's value.
    const escaped = ['X="a \\" b', `y ${FLY.fm2}`, 'c"', 'Y=1'].join('\r\n');
    expect(withholdFromEnvFile(escaped)).toEqual({ text: 'Y=1', left: ['X'] });
    // A line inside a quoted value is not read as an entry of its own.
    const inside = ['X="a', 'Z=1', 'b"', 'Y=1'].join('\n');
    expect(withholdFromEnvFile(inside)).toEqual({ text: inside, left: [] });
  });

  it('reads compose lists, YAML and JSON entries', () => {
    const file = [
      'environment:',
      '  - DATABASE_URL=postgres://localhost/app',
      '  - GH_TOKEN=plain',
      '  - "FLY_API_TOKEN=plain"',
      `  - 'REGISTRY_AUTH=${GITHUB.pat}'`,
      '  FLY_ACCESS_TOKEN: plain',
      '  MY_GITHUB_TOKEN: "plain"',
      '{',
      '  "SENTRY_DSN": "https://x@sentry.example/1",',
      '  "SPRITES_TOKEN": "plain",',
      `  "DEPLOY": "${FLY.v1}"`,
      '}',
    ].join('\n');
    const out = withholdFromEnvFile(file);
    expect(out.text).toBe(['environment:', '  - DATABASE_URL=postgres://localhost/app', '{', '  "SENTRY_DSN": "https://x@sentry.example/1",', '}'].join('\n'));
    expect(out.left).toEqual(['GH_TOKEN', 'FLY_API_TOKEN', 'REGISTRY_AUTH', 'FLY_ACCESS_TOKEN', 'MY_GITHUB_TOKEN', 'SPRITES_TOKEN', 'DEPLOY']);
  });

  it('does not strip prose that only mentions a prefix', () => {
    const file = '# fm2_config is the file, FlyV1 compatible\nNOTE="see fo1_style"\n';
    expect(withholdFromEnvFile(file)).toEqual({ text: file, left: [] });
  });

  it('leaves a file with none of them untouched', () => {
    const file = 'A=1\nB="two words"\n';
    expect(withholdFromEnvFile(file)).toEqual({ text: file, left: [] });
  });
});

describe('route: Settings → Environment, from this Mac', () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  let dir = '';
  afterEach(async () => {
    agent?.stop();
    await stack?.close();
    stack = null;
    agent = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    saveEnvironmentPatch(Object.fromEntries([...Object.keys(KEYS), 'OTHER_API_KEY', 'SENTRY_DSN'].map((k) => [k, null])));
  });

  async function setup() {
    dir = mkdtempSync(join(tmpdir(), 'withheld-'));
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((state) => ({ ...state, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), dir);
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir });
    await agent.start();
    return s;
  }

  const KEYS = { GH_TOKEN: canary(), GITHUB_PAT_WORK: canary(), FLY_API_TOKEN: canary(), FLY_ACCESS_TOKEN: canary(), SPRITES_TOKEN: canary(), SPRITE_ORG_TOKEN: canary(), NPM_AUTH: GITHUB.pat, DEPLOY_AUTH: FLY.v1, SENTRY_DSN: canary() };

  it('never offers, approves or sends them, names them, and sends the rest', async () => {
    saveEnvironmentPatch({ ...KEYS, OTHER_API_KEY: 'plain-value-kept' });
    const s = await setup();
    const candidates = agent!.candidates();
    const left = Object.keys(KEYS).filter((k) => k !== 'SENTRY_DSN');
    expect(candidates.filter((c) => c.leftOut).map((c) => c.key).sort()).toEqual([...left].sort());
    expect(candidates.filter((c) => !c.leftOut).map((c) => c.key).sort()).toEqual(['OTHER_API_KEY', 'SENTRY_DSN']);

    // Even with every one of them ticked (the sheet hides them, an API caller would not).
    const approved = await agent!.approve(candidates.map((c) => c.id));
    expect(approved.ok).toBe(true);
    expect(s.host.store.vault().items.map((i) => i.name).sort()).toEqual(['OTHER_API_KEY', 'SENTRY_DSN']);
    expect(approved.message).toContain('Left out, because GitHub, Fly and Sprites tokens never go to the cloud');
    for (const name of left) expect(approved.message, name).toContain(name);
    expect(approved.message).not.toContain('OTHER_API_KEY');
    for (const value of [...Object.values({ ...KEYS, SENTRY_DSN: '' }).filter(Boolean), ...Object.values(GITHUB), ...Object.values(FLY)]) expect(JSON.stringify(s.host.store.vault())).not.toContain(value);
  }, 60_000);

  it('addToCloud refuses them by name and says why; a key that later turns into one stops syncing', async () => {
    saveEnvironmentPatch({ SENTRY_DSN: 'first-value', FLY_API_TOKEN: canary() });
    const s = await setup();
    expect((await agent!.approve([])).ok).toBe(true);
    const ids = agent!.candidates().map((c) => c.id);
    const added = await agent!.addToCloud(ids);
    expect(added.stored).toEqual(['env::SENTRY_DSN']);
    expect(added.refused).toEqual([{ id: 'env::FLY_API_TOKEN', reason: expect.stringContaining('never sent to the cloud') }]);
    // The same key, now holding a Fly token, is not sent as its next version.
    saveEnvironmentPatch({ SENTRY_DSN: FLY.fm2 });
    expect(agent!.candidates().find((c) => c.key === 'SENTRY_DSN')!.leftOut).toBe(true);
    expect(await agent!.syncSecrets()).toEqual([]);
    expect(JSON.stringify(s.host.store.vault())).not.toContain(FLY.fm2);
    expect(s.host.store.vault().items).toMatchObject([{ name: 'SENTRY_DSN', version: 1, value: 'first-value' }]);
  }, 60_000);
});

describe('route: a remote MCP server’s URL and headers', () => {
  let store: ReturnType<typeof isolatedStore>;
  afterEach(() => store?.cleanup());

  it('a Fly or Sprites token in either is why a server stays out, as a GitHub token already was', () => {
    store = isolatedStore();
    const header = (value: string) => ({ url: 'https://mcp.example.com/mcp', headers: { authorization: `Bearer ${value}` } });
    expect(withheldMcpReason(header(FLY.fm2))).toContain('Fly or Sprites token');
    expect(withheldMcpReason({ url: `https://mcp.example.com/mcp?token=${FLY.fm1}` })).toContain('Fly or Sprites token');
    expect(withheldMcpReason(header(GITHUB.ghp))).toContain('GitHub');
    expect(withheldMcpReason(header('plain-value'))).toBeNull();
    saveMcpServer({ name: 'fly', scope: { kind: 'all' }, transport: 'http', url: 'https://mcp.example.com/mcp', headers: [{ key: 'authorization', value: `Bearer ${FLY.fm2}` }] });
    saveMcpServer({ name: 'plain', scope: { kind: 'all' }, transport: 'http', url: 'https://mcp.example.org/mcp', headers: [{ key: 'authorization', value: 'Bearer plain-value' }] });
    const [fly, plain] = ['fly', 'plain'].map((name) => listMcpServers().find((s) => s.name === name)!);
    expect(mcpLeftOutReason(fly!)).toContain('Fly or Sprites token');
    expect(mcpLeftOutReason(plain!)).toBeNull();
  });
});

describe('routes on the cloud host: a push, and a launch', () => {
  let env: GithubEnv | undefined;
  afterEach(async () => {
    await env?.close();
    env = undefined;
  });
  const item = (name: string, value: string, kind: PushItem['kind'] = 'env'): PushItem => ({ id: `env:/repo/a:${name}`, project: '/repo/a', name, kind, version: 1, value, cloudOnly: true, cloudOnlyConfirmed: true });

  it('refuses a push of one by a Fly or Sprites name, or any token in the value, and keeps the rest', async () => {
    const theirs = [item('FLY_API_TOKEN', 'plain-looking'), item('SPRITES_TOKEN', 'plain-looking'), item('DEPLOY_AUTH', FLY.v1), item('REGISTRY_AUTH', FLY.fm1), item('NPM_AUTH', GITHUB.pat), item('HARNESS_AUTH', FLY.fm2, 'harness'), item('CLI_AUTH', GITHUB.ghp, 'cli')];
    env = await startGithubEnv({ items: [...theirs, item('OTHER_KEY', 'kept')] });
    expect(env.stack.host.store.vault().items.map((i) => i.name)).toEqual(['OTHER_KEY']);
    const refusals = env.audits('push-refused');
    expect(refusals.map((a) => a.data.id).sort()).toEqual(theirs.map((i) => i.id).sort());
    for (const a of refusals) expect(a.data.reason).toContain('never sent to the cloud');
    expect(JSON.stringify(env.stack.host.store.audit())).not.toMatch(/MARKER/);
  }, 60_000);

  it('refuses a remote MCP server whose headers hold a Fly token', async () => {
    const value = JSON.stringify({ v: 1, serverId: 'srv1', name: 'srv1', url: 'https://mcp.example.com/mcp', headers: { authorization: `Bearer ${FLY.fm2}` } });
    env = await startGithubEnv({ items: [{ id: 'mcp:srv1', project: '', name: 'srv1', kind: 'mcp', version: 1, value, cloudOnly: false }] });
    expect(env.stack.host.store.vault().items).toEqual([]);
    expect(env.audits('push-refused').map((a) => a.data.reason)).toEqual([expect.stringContaining('Fly or Sprites token')]);
  }, 60_000);

  it('withholds them from a launch even when one is already in the vault, and names them in the audit', async () => {
    env = await startGithubEnv({ items: [item('OTHER_KEY', 'kept')] });
    const vault = env.stack.host.store.vault();
    const stored = [item('FLY_API_TOKEN', 'plain-looking'), item('FLY_ACCESS_TOKEN', 'plain-looking'), item('SPRITES_TOKEN', 'plain-looking'), item('DEPLOY_AUTH', FLY.v1), item('NPM_AUTH', GITHUB.pat), item('GITHUB_PAT_WORK', 'plain-looking')];
    env.stack.host.store.saveVault({ ...vault, items: [...vault.items, ...stored] });
    const m = await env.machine({ project: '/repo/a' });
    m.machine.start();
    // A launch with keys waits for the marker this machine reports at boot.
    let launch: Awaited<ReturnType<typeof m.launch>> | undefined;
    for (let i = 0; i < 50 && !launch; i++) {
      launch = await m.launch().catch(() => undefined);
      if (!launch) await new Promise<void>((r) => setTimeout(r, 200));
    }
    if (!launch) throw new Error('no launch');
    expect(launch.env.OTHER_KEY).toBe('kept');
    for (const name of stored.map((i) => i.name)) expect(launch.env[name], name).toBeUndefined();
    expect(JSON.stringify(launch.env)).not.toMatch(/MARKER|FlyV1|fm2_/);
    // The placeholder, not the person's token, is what GH_TOKEN holds.
    expect(launch.env.GH_TOKEN).toMatch(/^sbx_secret_/);
    const released = env.audits('launch-released').at(-1)!.data;
    expect(released.withheld).toEqual(expect.arrayContaining(stored.map((i) => i.name)));
    expect(released.names).toContain('OTHER_KEY');
    expect(released.names).not.toContain('FLY_API_TOKEN');
  }, 60_000);
});
