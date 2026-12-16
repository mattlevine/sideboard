import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { downScoped } from '../testing/sprites-fixture-down.js';
import { startFakeSprites } from '../testing/fake-sprites-http.js';
import { mintOrgToken, SpritesHttp } from './sprites-http.js';

/**
 * The real-Sprites fixture tears down only its own run (review blocker 3): the
 * scoped teardown it runs, against two `sbsp-` stacks in one org, and the
 * script itself, whose `all` must not arm `down` before its preflight passes.
 */

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

describe('the Sprites fixture’s teardown (review blocker 3)', () => {
  it('removes this run’s Sprites (its host Sprite included), link grant, connector and tokens, and leaves another sbsp- stack in the same org alone', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const org = new SpritesHttp(server.fake.orgToken(), server.url);
    const make = async (stack: string) => {
      for (const n of [`${stack}-ws-tpl-r1`, `${stack}-ws-w-aaaaaaaa-bbbbbbbbbb`, `${stack}-probe`, `${stack}-host`]) await org.createSprite({ name: n });
      await org.createGrant({ id: `${stack}-link`, service: 'link', sourceLabels: [`${stack}-all`], targetLabels: [`sprite.sprite:${stack}-host`] });
      const c = await org.createCustomApiConnection({ name: `sideboard ${stack} anthropic`, baseApiUrl: 'https://postman-echo.com', credential: 'SBX_CANARY_x', auth: { method: 'custom_header', header: 'x-api-key' }, accessPolicy: { spriteLabels: [`${stack}-p-aaaaaaaa`] } });
      await mintOrgToken(server.fake.flyLogin, 'o', `sbsp fixture ${stack} stack root`, server.url);
      return c.id;
    };
    const mine = await make('sbsp-aaa111');
    await make('sbsp-bbb222');
    const report = await downScoped(org, org, { stack: 'sbsp-aaa111', connectorIds: [mine] }, { self: [], settleMs: 0 });
    expect(report.ok).toBe(true);
    expect(report.destroyed.sort()).toEqual(['sbsp-aaa111-host', 'sbsp-aaa111-probe', 'sbsp-aaa111-ws-tpl-r1', 'sbsp-aaa111-ws-w-aaaaaaaa-bbbbbbbbbb']);
    expect([...server.fake.sprites.keys()].sort()).toEqual(['sbsp-bbb222-host', 'sbsp-bbb222-probe', 'sbsp-bbb222-ws-tpl-r1', 'sbsp-bbb222-ws-w-aaaaaaaa-bbbbbbbbbb']);
    expect(report.deletedGrants).toEqual(['sbsp-aaa111-link']);
    expect([...server.fake.plane.grants.values()].map((g) => g.id)).toEqual(['sbsp-bbb222-link']);
    expect([...server.fake.connections.values()].map((c) => c.name)).toEqual(['sideboard sbsp-bbb222 anthropic']);
    const live = (await org.listTokens()).filter((t) => !t.revoked).map((t) => t.description);
    expect(live).toContain('sbsp fixture sbsp-bbb222 stack root');
    expect(live).not.toContain('sbsp fixture sbsp-aaa111 stack root');
  });

  it('`all` arms down only after the preflight: a missing login or another run’s state tears nothing down', () => {
    const root = mkdtempSync(join(tmpdir(), 'sbsp-script-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, 'bin');
    const state = join(root, 'state');
    mkdirSync(bin);
    mkdirSync(state);
    const calls = join(root, 'calls.log');
    // A `fly` that records every call; `auth whoami` fails unless FLY_STUB_SIGNED_IN=1.
    writeFileSync(join(bin, 'fly'), `#!/bin/sh\necho "fly $*" >> ${JSON.stringify(calls)}\nif [ "$1 $2" = "auth whoami" ] && [ "$FLY_STUB_SIGNED_IN" != "1" ]; then exit 1; fi\nif [ "$1 $2" = "apps list" ]; then echo '[{"Name":"sbsp-other1-host"}]'; fi\nexit 0\n`);
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> ${JSON.stringify(calls)}\nexit 0\n`);
    for (const f of ['fly', 'docker']) chmodSync(join(bin, f), 0o755);
    const script = new URL('../../../../../scripts/cloud-sec/sprites-fixture.sh', import.meta.url).pathname;
    const run = (env: Record<string, string>) => spawnSync('bash', [script, 'all'], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SPRITES_ORG: 'o', FLY_FIXTURE_SHARED_ORG: '1', SPRITES_FIXTURE_STATE: state, ...env }, encoding: 'utf8' });
    const destructive = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '').split('\n').filter((l) => /apps destroy|tokens revoke|apps create/.test(l));

    const noLogin = run({});
    expect(noLogin.status).toBe(2);
    expect(noLogin.stderr).toMatch(/not signed in/);
    expect(destructive()).toEqual([]);

    // Another run is still recorded here: refuse, and do not tear it down from this invocation.
    const other = { stack: 'sbsp-other1', hostApp: 'sbsp-other1-host', org: 'o' };
    writeFileSync(join(state, 'sprites-state.json'), JSON.stringify(other));
    const stale = run({ FLY_STUB_SIGNED_IN: '1' });
    expect(stale.status).toBe(2);
    expect(stale.stderr).toMatch(/sbsp-other1 is still recorded here; run down first/);
    expect(destructive()).toEqual([]);
    expect(JSON.parse(readFileSync(join(state, 'sprites-state.json'), 'utf8'))).toEqual(other);
    void execFileSync;
  });
});
