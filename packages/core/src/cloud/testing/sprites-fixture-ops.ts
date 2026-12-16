import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectProjectKey } from '../sprites/connectors.js';
import { stackCents } from '../sprites/cost.js';
import { ensureProjectTemplate, ensureTemplate, mintStackTokens } from '../sprites/provision.js';
import { mintOrgToken, SpritesHttp } from '../sprites/sprites-http.js';
import { bundleDigest, templateSetupScript } from '../sprites/template-setup.js';
import { runSpritesChecks } from './sprites-fixture-checks.js';
import { downScoped } from './sprites-fixture-down.js';

/**
 * The Sprites side of the fixture (scripts/cloud-sec/sprites-fixture.sh,
 * docs/system/self-hosted-cloud.md §21.13, phase 3), run on the Mac with the
 * person's Fly login. Every Sprite, token description and connection it makes
 * is under `sbsp`, and `down` removes them all and then verifies the org has
 * none left, org tokens included. Canaries only.
 *
 *   node sprites-fixture-ops.js up    <state dir>   # stack root, template, tokens, a canary connector
 *   node sprites-fixture-ops.js run   <state dir>   # the checks (sprites-fixture-checks.ts)
 *   node sprites-fixture-ops.js down  <state dir>   # destroy, revoke, verify
 */

export type FixtureState = {
  stack: string;
  org: string;
  release: string;
  hostApp: string;
  hostMachine?: string;
  routeHost?: string;
  root?: string;
  template?: string;
  checkpoint?: string;
  /** Project /a's labeled template (§21.6): its workspaces fork it, so they carry the connector's label. */
  projectTemplates?: Record<string, { name: string; checkpoint: string }>;
  tokens?: { host: string; fork: string; usage: string; hostId: string; forkId: string; usageId: string; expires: (string | null)[] };
  connector?: { id: string; canary: string };
  startedAt: string;
};

export const FIXTURE_DESC = 'sbsp fixture';
const PART = 8 * 1024 * 1024;

export function readState(dir: string): FixtureState {
  return JSON.parse(readFileSync(join(dir, 'sprites-state.json'), 'utf8')) as FixtureState;
}

export function writeState(dir: string, s: FixtureState): void {
  writeFileSync(join(dir, 'sprites-state.json'), `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
}

export function flyLogin(): string {
  const t = execFileSync('fly', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split('\n').pop()!.trim();
  if (!t) throw new Error('no Fly login');
  return t;
}

/** A short-lived org token for one fixture step; the caller revokes it by description. */
export async function admin(s: FixtureState, what: string, opts: { timeoutMs?: number } = {}): Promise<SpritesHttp> {
  return new SpritesHttp(await mintOrgToken(flyLogin(), s.org, `${FIXTURE_DESC} ${s.stack} ${what}`), undefined, opts);
}

export async function revokeByDescription(api: SpritesHttp, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for (const t of await api.listTokens()) if (!t.revoked && t.description.startsWith(prefix)) out.push(t.id);
  // Others first, the presenting token last (its revoke ends this client).
  for (const id of out) await api.revokeToken(id).catch(() => {});
  return out;
}

async function up(dir: string): Promise<void> {
  const s = readState(dir);
  const description = `${FIXTURE_DESC} ${s.stack} stack root`;
  const rootToken = await mintOrgToken(flyLogin(), s.org, description);
  const api = new SpritesHttp(rootToken);
  s.root = (await api.listTokens()).find((t) => t.description === description && !t.revoked)?.id;
  writeState(dir, s);
  const bundle = readFileSync(join(dir, 'workspace-bundle.tgz'));
  const t0 = Date.now();
  const template = await ensureTemplate(api, {
    stack: s.stack,
    release: s.release,
    // As deploy does: the deny-all base; ensureTemplate opens the package mirrors only while the setup runs (review blocker 2).
    policy: [{ action: 'deny', domain: '*' }],
    prepare: async (name) => {
      const parts: string[] = [];
      for (let i = 0; i * PART < bundle.length; i++) {
        const p = `/var/tmp/sb-bundle.part${String(i).padStart(3, '0')}`;
        await api.writeFile(name, p, bundle.subarray(i * PART, (i + 1) * PART).toString('base64'), '0600');
        parts.push(p);
      }
      const asm = await api.exec(name, ['sh', '-c', `cat ${parts.join(' ')} | base64 -d > /var/tmp/sideboard-workspace.tgz && rm -f ${parts.join(' ')}`], { user: 'root', timeoutMs: 300_000 });
      if (asm.exitCode !== 0) throw new Error(`bundle: ${asm.stderr}`);
      const r = await api.exec(name, ['sh', '-c', templateSetupScript({ path: '/var/tmp/sideboard-workspace.tgz', sha256: bundleDigest(bundle) })], { user: 'root', timeoutMs: 600_000 });
      console.log(`[sprites-fixture] template setup exit ${r.exitCode}: ${(r.stdout + r.stderr).trim().split('\n').slice(-3).join(' | ')}`);
      if (!r.stdout.includes('template-ready')) throw new Error('template setup failed');
    },
  });
  console.log(`[sprites-fixture] template ${template.name} ${template.checkpoint} in ${Math.round((Date.now() - t0) / 1000)} s`);
  const projectA = await ensureProjectTemplate(api, { stack: s.stack, release: s.release, template, project: '/a' });
  console.log(`[sprites-fixture] project template ${projectA.name} ${projectA.checkpoint}`);
  const tokens = await mintStackTokens(api, { stack: s.stack, release: s.release, maxSprites: 12, projectTemplates: [projectA.name] });
  const canary = `SBX_CANARY_${Math.random().toString(36).slice(2, 14)}`;
  const conn = await connectProjectKey(api, { stack: s.stack, project: '/a', kind: 'anthropic', credential: canary, baseApiUrl: 'https://postman-echo.com' });
  await api.updateConnectionPolicy(conn.id, { spriteLabels: conn.accessPolicy.spriteLabels, allowedEndpoints: ['/headers', '/get*', '/post', '/redirect-to*'] });
  Object.assign(s, {
    template: template.name,
    checkpoint: template.checkpoint,
    projectTemplates: { '/a': projectA },
    connector: { id: conn.id, canary },
    tokens: { host: tokens.host.token, fork: tokens.fork.token, usage: tokens.usage.token, hostId: tokens.host.id, forkId: tokens.fork.id, usageId: tokens.usage.id, expires: [tokens.host.expiresAt, tokens.fork.expiresAt, tokens.usage.expiresAt] },
  });
  writeState(dir, s);
}

/** This run's Sprites, connections and tokens only (sprites-fixture-down.ts; review blocker 3), verified with a fresh token. */
async function down(dir: string): Promise<void> {
  const s = readState(dir);
  const api = await admin(s, 'down');
  // The run's spend, from /v1/usage at list prices, before anything is destroyed (cost.ts).
  const cents = await api.usage(s.startedAt).then((rows) => stackCents(rows, `${s.stack}-`), (e: Error) => (console.log(`[sprites-fixture] usage: ${e.message}`), null));
  console.log(`[sprites-fixture] this run's Sprites usage: ${cents === null ? 'unread' : `${cents.toFixed(2)} cents`} at list prices`);
  const verify = await admin(s, 'verify');
  const self = [`${FIXTURE_DESC} ${s.stack} down`, `${FIXTURE_DESC} ${s.stack} verify`];
  const report = await downScoped(api, verify, { stack: s.stack, connectorIds: s.connector ? [s.connector.id] : [] }, { self, log: (l) => console.log(`[sprites-fixture] ${l}`) });
  await revokeByDescription(api, self[0]!);
  await revokeByDescription(verify, self[1]!);
  writeFileSync(join(dir, 'sprites-down.json'), JSON.stringify({ cents, ...report, at: new Date().toISOString() }, null, 2));
  console.log(`[sprites-fixture] verify: ${s.stack}'s sprites ${report.leftSprites.length}, connections ${report.leftConns.length}, tokens ${report.leftTokens.length}`);
  if (!report.ok) process.exit(1);
}

const [cmd, dir] = process.argv.slice(2);
if (!dir || !existsSync(dir)) {
  console.error('usage: sprites-fixture-ops.js up|run|down <state dir>');
  process.exit(2);
}
(cmd === 'up' ? up(dir) : cmd === 'down' ? down(dir) : cmd === 'run' ? runSpritesChecks(dir) : Promise.reject(new Error(`unknown ${cmd}`))).catch((err: unknown) => {
  console.error(`[sprites-fixture] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
