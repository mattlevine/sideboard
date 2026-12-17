import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { deploy, type CloudCliDeps } from '../cli/deploy.js';
import { convergeSpritesWorkspaces } from '../cli/deploy-sprites.js';
import { destroy, plan, status } from '../cli/manage.js';
import { followForgottenDevice, limitNewWorkspaces, lockSpritesStack } from '../cli/sprites-mac.js';
import { cloudWorkspacesStatus } from '../cli/workspaces.js';
import { updateMacCloudState } from '../mac-state.js';
import { readStackConfig, stackConfigPath } from '../stack-config.js';
import type { ExecHandler } from '../testing/fake-sprites.js';
import type { FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { bareHost, cliOnSprites, ORG, spritesDeps, statusOf } from '../testing/host-review-harness.js';
import { HOST_ENV_TOOL_PATH } from '../testing/sprites-host-guest.js';
import { workspaceSpriteName } from './naming.js';
import { isSessionToken } from './org-session.js';
import type { SpritesApi } from './sprites-api.js';
import { mintOrgToken, SpritesHttp } from './sprites-http.js';

/**
 * The third review of #630 (§21.24d): nothing changes anything of the stack's names before the host's ownership is
 * verified, and a read-only command writes nothing. Each test fails without its fix; the last one runs every
 * read-only command against a foreign host and a half-made host and counts the platform's changing calls.
 */

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});
const track = (fn: () => Promise<void> | void) => void cleanup.push(fn);

/** `method` on `api`, then `after(args)` once it answered: a platform change racing the call. */
function tap(api: SpritesApi, method: keyof SpritesApi, after: (...args: unknown[]) => Promise<void>): SpritesApi {
  return new Proxy(api, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (typeof v !== 'function') return v;
      const f = (v as (...a: unknown[]) => Promise<unknown>).bind(target);
      return prop === method ? async (...a: unknown[]) => { const r = await f(...a); await after(...a); return r; } : f;
    },
  });
}

/** Someone replaces `<stack>-host` (same name, not this Mac's) and a workspace of the stack's names with a $5 cap. */
async function replaceHost(admin: SpritesApi, stack: string, checkpoints = 0): Promise<void> {
  await admin.destroySprite(`${stack}-host`).catch(() => {});
  await admin.createSprite({ name: `${stack}-host` });
  for (let i = 0; i < checkpoints; i++) await admin.createCheckpoint(`${stack}-host`);
}

async function rootRecorded(server: FakeSpritesServer, dir: string, stack: string): Promise<SpritesHttp> {
  const description = `sideboard ${stack} stack root`;
  const root = new SpritesHttp(await mintOrgToken(server.fake.flyLogin, ORG, description, server.url), server.url);
  const id = [...server.fake.tokens.values()].find((t) => t.description === description)!.id;
  updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), root: id } } }), dir);
  return root;
}

describe('the host on a Sprite: the third review of #630', () => {
  it('1: status, a create’s spend limit and deploy --workspaces change no workspace and mint nothing while the host is not this Mac’s', async () => {
    const h = await bareHost(track);
    await rootRecorded(h.server, h.dir, 'sbsp');
    await replaceHost(h.admin, 'sbsp');
    const ws = workspaceSpriteName('sbsp', '/repo/a', 'op1');
    await h.admin.createSprite({ name: ws });
    await h.admin.updateSprite(ws, { spendLimitCents: 500 });
    const problems = await statusOf(h.dir, h.server);
    expect(problems.join('\n')).toMatch(/Spend limits were not applied: the sbsp-ws- Sprites may be another stack's/);
    expect(await limitNewWorkspaces(h.dir, h.mac, ws)).toMatch(/not set yet \(sbsp-host is not the host this Mac created\)/);
    expect(h.server.fake.get(ws).spendLimitCents).toBe(500);
    const tokens = h.server.fake.tokens.size;
    const deps = { dir: h.dir, out: () => {}, fly: h.fly, sprites: spritesDeps(h.server) } as unknown as CloudCliDeps & { sprites: ReturnType<typeof spritesDeps> };
    await expect(convergeSpritesWorkspaces(deps, readStackConfig(h.dir)!)).rejects.toThrow(/Deploy the cloud host first .*nothing was changed/);
    expect([...h.server.fake.tokens.values()].slice(tokens).filter((t) => !isSessionToken(t)).map((t) => t.description)).toEqual([]);
    expect([...h.server.fake.sprites.keys()].filter((n) => n.includes('-tpl-'))).toEqual([]);
  });

  it('2: a host replaced during Lock keeps its checkpoints and is not stopped; Lock reports not-ours', async () => {
    for (const checkpoints of [2, 0]) {
      let admin: SpritesApi | null = null;
      let replaced = false;
      const h = await bareHost(track, (a) => tap(a, 'listCheckpoints', async (name) => void (name === 'sbsp-host' && !replaced && ((replaced = true), await replaceHost(admin!, 'sbsp', checkpoints)))));
      admin = h.admin;
      for (let i = 0; i < checkpoints; i++) await h.admin.createCheckpoint('sbsp-host');
      const lock = await lockSpritesStack(h.dir, h.mac);
      expect([checkpoints, lock?.host, lock?.hostStopped]).toEqual([checkpoints, 'not-ours', false]);
      expect(lock!.failed.join()).toMatch(/sbsp-host was replaced during Lock by a Sprite this Mac did not create/);
      expect([h.server.fake.get('sbsp-host').status, h.server.fake.get('sbsp-host').checkpoints.length]).toEqual(['running', checkpoints]);
    }
  });

  it('3: an idle_stop deploy now refuses does not stop Lock, the forgotten-device cleanup or destroy', async () => {
    const c = await cliOnSprites(track);
    await deploy(c.deps, { waitForApprovalMs: 0 });
    const path = stackConfigPath(c.dir);
    writeFileSync(path, readFileSync(path, 'utf8').replace(/idle_stop\s*=\s*"15m"/, 'idle_stop = "30s"'));
    const forgot = await followForgottenDevice(c.dir, spritesDeps(c.server));
    expect(forgot).toMatch(/^Sprites: workspaces cut off from the host/);
    expect((await lockSpritesStack(c.dir, spritesDeps(c.server)))?.failed).toEqual([]);
    await expect(deploy(c.deps, { waitForApprovalMs: 0 })).rejects.toThrow(/idle_stop must be between 1m and 24h/);
    await destroy(c.deps, 'matt');
    expect(c.server.fake.sprites.has('matt-host')).toBe(false);
  });

  it('4: plan on a host whose create was interrupted says to run deploy, and repairs nothing', async () => {
    const c = await cliOnSprites(track, killFirstEnvInstall('matt-host'));
    await expect(deploy(c.deps, { waitForApprovalMs: 0 })).rejects.toThrow(/env tool could not be installed/);
    const before = c.execs.length;
    await plan(c.deps);
    expect(c.stack.out.join('\n')).toMatch(/The cloud host's setup is incomplete .*run sideboard cloud deploy to finish it/);
    expect(c.execs.slice(before).map((e) => e.argv.join(' ')).filter((a) => !/echo env-present$/.test(a))).toEqual([]);
    expect(c.server.fake.get('matt-host').disk.has(HOST_ENV_TOOL_PATH)).toBe(false); // the interrupted setup is left for deploy
  });

  /** Every read-only command, against a host that is not this Mac's and one whose create was interrupted. */
  const READ_ONLY: [string, (deps: CloudCliDeps) => Promise<unknown>][] = [
    ['plan', (d) => plan(d)],
    ['status', (d) => status(d)],
    ['workspaces status', (d) => cloudWorkspacesStatus(d)],
  ];
  const SCENARIOS: [string, () => Promise<{ c: Awaited<ReturnType<typeof cliOnSprites>>; ws?: string }>][] = [
    [
      'a host this Mac did not create',
      async () => {
        const c = await cliOnSprites(track);
        await rootRecorded(c.server, c.dir, 'matt');
        await c.admin.createSprite({ name: 'matt-host' });
        await c.admin.putService('matt-host', 'link', { argv: ['true'], endpoint: { port: 8791, protocol: 'tcp' }, description: 'Sideboard cloud host router: x (release=0.1.392 image=y)' });
        const ws = workspaceSpriteName('matt', '/repo/a', 'op1');
        await c.admin.createSprite({ name: ws });
        await c.admin.updateSprite(ws, { spendLimitCents: 500 });
        return { c, ws };
      },
    ],
    [
      'a host whose create was interrupted',
      async () => {
        const c = await cliOnSprites(track, killFirstEnvInstall('matt-host'));
        await deploy(c.deps, { waitForApprovalMs: 0 }).catch(() => {});
        return { c };
      },
    ],
  ];
  for (const [scenario, make] of SCENARIOS) {
    for (const [command, run] of READ_ONLY) {
      it(`read-only: ${command} against ${scenario} makes no changing call`, async () => {
        const { c, ws } = await make();
        const calls = c.server.fake.calls.length;
        const execs = c.execs.length;
        await run(c.deps);
        const sessionToken = (id: string) => [...c.server.fake.tokens.values()].some((t) => t.id === id && isSessionToken(t));
        const changing = c.server.fake.calls.slice(calls).map((x) => x.op).filter((op) => {
          if (op.startsWith('GET ') || /\/exec$/.test(op)) return false;
          if (/^POST \/v1\/organizations\/[^/]+\/tokens$/.test(op)) return false; // the command's own session token…
          const revoke = /^DELETE \/v1\/tokens\/([^/]+)$/.exec(op);
          return !(revoke && sessionToken(revoke[1]!)); // …and its revoke
        });
        expect(changing).toEqual([]);
        // A read of the host is the env tool's presence check at most; on a host that is not this Mac's, nothing runs.
        const ran = c.execs.slice(execs).map((e) => e.argv.join(' '));
        expect(ran.filter((a) => !/echo env-present$/.test(a))).toEqual([]);
        if (ws) expect([ran, c.server.fake.get(ws).spendLimitCents]).toEqual([[], 500]);
      });
    }
  }
});

/** A first deploy killed while it installs the host's env tool (after the Sprite exists and its birth is recorded). */
function killFirstEnvInstall(host: string): ExecHandler {
  let interrupt = true;
  return (sp, argv) => (sp.name === host && interrupt && /echo env-ready/.test(argv.join(' ')) ? ((interrupt = false), { exitCode: 137, stdout: '', stderr: 'Killed' }) : null);
}
