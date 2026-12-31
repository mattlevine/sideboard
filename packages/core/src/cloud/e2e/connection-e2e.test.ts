import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { AUTOMATIONS_FEATURE } from '../automation/types.js';
import { revokeSecret, workspaceOp } from '../client/client-flows.js';
import type { CloudClient } from '../client/cloud-client.js';
import { CONNECTIONS_FEATURE } from '../connection-item.js';
import { newMachineToken } from '../host/launch-bearers.js';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { canary, startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { startFakeVendors, type VendorReply, type VendorRequest } from '../testing/connection-env.js';
import { approveAsOwner } from '../testing/flows.js';
import { STACK_PROTOCOL, type WorkspaceBoot } from '../workspace/wire.js';

/**
 * S2 of sharing the connected Vercel and Supabase tokens
 * (docs/system/self-hosted-cloud.md §28) with the real CLIs: a workspace
 * machine as a Linux container, with its uids, firewall and egress proxy; the
 * cloud host's router in this process; fake vendors behind it. The container
 * resolves nothing outside, so no vendor is ever reached. Every token is made up.
 *
 *   docker build --build-arg HARNESSES=0 --build-arg CONNECTION_CLIS=1 -f apps/workspace/Dockerfile -t sideboard-workspace:dev .
 *   CLOUD_SEC_E2E=1 pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/connection-e2e.test.ts
 */

const RUN = process.env.CLOUD_SEC_E2E === '1';
const IMAGE = process.env.CLOUD_SEC_WS_IMAGE || 'sideboard-workspace:dev';
const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..');

const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim();
const run = promisify(execFile);
/** Async: the cloud host's router is in this process and must keep serving. */
const as = async (container: string, user: string, script: string) => (await run('docker', ['exec', '--user', user, container, 'sh', '-c', script], { encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }).catch((e: { stdout?: string }) => ({ stdout: e.stdout ?? '' }))).stdout.trim();

const PROJECT = 'prj_madeup1';
const TEAM = 'team_madeup1';
const REF = 'mainprojectxxxxxxxxx';
const OIDC = 'made-up-oidc-token';

/** What each command the CLIs run here needs answered. */
function vendors(req: VendorRequest, res: ServerResponse): VendorReply | 'taken' {
  const [path = ''] = req.url.split('?');
  const page = { count: 1, next: null, prev: null };
  if (req.vendor === 'vercel') {
    const team = { id: TEAM, slug: 'demo-team', name: 'Demo', membership: { role: 'OWNER' }, createdAt: 1, billing: { plan: 'pro' } };
    const project = { id: PROJECT, name: 'demo', accountId: TEAM, orgId: TEAM, framework: null, devCommand: null, installCommand: null, buildCommand: null, outputDirectory: null, rootDirectory: null, nodeVersion: '22.x', createdAt: 1, updatedAt: 1, targets: {}, latestDeployments: [] };
    const deployment = { id: 'dpl_madeup1', uid: 'dpl_madeup1', url: 'demo-abc.vercel.app', name: 'demo', readyState: 'READY', status: 'READY', target: null, projectId: PROJECT, ownerId: TEAM, createdAt: 1, alias: [], aliasAssigned: true };
    if (path.endsWith('/user')) return { body: { user: { id: 'user_madeup', username: 'made-up', email: 'made-up@example.com', name: 'Made Up', version: 'northstar', defaultTeamId: TEAM, softBlock: null } } };
    if (path.endsWith('/teams')) return { body: { teams: [team], pagination: page } };
    if (/\/teams\/[^/]+$/.test(path)) return { body: team };
    if (path.includes('/env/pull/')) return { body: { env: { PULLED: 'yes', VERCEL_OIDC_TOKEN: OIDC }, buildEnv: {} } };
    if (path.endsWith('/env')) return { body: { envs: [{ id: 'e1', key: 'PULLED', value: '', type: 'encrypted', target: ['development'], createdAt: 1 }] } };
    if (/\/projects\/[^/]+$/.test(path)) return { body: project };
    if (path.endsWith('/projects')) return { body: { projects: [project], pagination: page } };
    if (path.endsWith('/files')) return { body: {} };
    if (path.endsWith('/events')) return { body: [] };
    if (/\/deployments\/[^/]+$/.test(path)) return { body: deployment };
    if (path.endsWith('/deployments')) return { body: req.method === 'POST' ? deployment : { deployments: [], pagination: page } };
    if (path.endsWith('/redirect')) return { status: 302, headers: { location: 'https://elsewhere.example/' } };
    return { body: {} };
  }
  const project = { id: REF, ref: REF, name: 'demo', organization_id: 'org1', organization_slug: 'org1', region: 'us-east-1', created_at: '2026-01-01T00:00:00Z', status: 'ACTIVE_HEALTHY', database: { host: `db.${REF}.supabase.co`, version: '17.4.1', postgres_engine: '17', release_channel: 'ga' } };
  if (path === '/v1/projects') return { body: [project] };
  if (path === `/v1/projects/${REF}`) return { body: project };
  if (path.endsWith('/functions/deploy')) return { status: 201, body: { id: 'fn1', slug: 'hello', name: 'hello', status: 'ACTIVE', version: 1 } };
  if (path.endsWith('/functions') || path.endsWith('/branches')) return { body: [] };
  if (path.endsWith('/secrets')) return req.method === 'GET' ? { body: [{ name: 'LISTED_SECRET', value: 'digest' }] } : { status: 201 };
  if (path.endsWith('/api-keys')) return { body: [{ name: 'anon', api_key: 'eyJmadeupanon' }] };
  if (path.endsWith('/types/typescript')) return { body: { types: 'export type Database = {}' } };
  if (path.includes('/database/query')) return { status: 201, body: [{ answer: 'from-the-database' }] };
  res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"not in the fake"}');
  return 'taken';
}

/** A call with a credential of the sandbox's own, which a shared connection has nothing to do with. */
const own = (url: string, extra = '') => `curl -s -o /dev/null -w "%{http_code}" ${extra} -H "Authorization: Bearer the-sandboxes-own-token" ${url}`;

/** The agent's commands, by the name the test reads each back under. */
const COMMANDS: Record<string, string> = {
  version: 'vercel --version && supabase --version',
  whoami: 'vercel whoami',
  list: 'vercel project ls',
  link: 'vercel link --yes --project demo && test -f .vercel/project.json && cat .env.local 2>/dev/null; test -f .vercel/project.json',
  envls: 'vercel env ls',
  pull: 'vercel env pull --yes .env.pulled && cat .env.pulled',
  api: 'vercel api /v2/user',
  deploy: 'echo "<h1>made up</h1>" > index.html && vercel deploy --yes',
  projectrm: 'yes | vercel project rm demo',
  tokens: 'vercel tokens add made-up',
  redirect: 'curl -s -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $VERCEL_TOKEN" https://api.vercel.com/redirect',
  own: own('https://api.vercel.com/v2/user'),
  // The other names of the two APIs, and a delete said in a body.
  aliasread: own('https://api.zeit.co/v2/user'),
  aliasrm: own('https://vercel.com/api/v9/projects/prj_1', '-X DELETE'),
  sbaliasrm: own(`https://api.supabase.io/v1/projects/${REF}`, '-X DELETE'),
  uninstall: own('https://api.vercel.com/v1/installations/icfg_1', `-X PATCH -H "content-type: application/json" -d '{"status":"uninstalled"}'`),
  sbprojects: 'supabase projects list',
  sblink: `supabase link --project-ref ${REF}`,
  sbfunctions: 'supabase functions list',
  sbdeploy: 'mkdir -p supabase/functions/hello && echo "Deno.serve(() => new Response())" > supabase/functions/hello/index.ts && supabase functions deploy hello --use-api --yes',
  sbsecrets: 'supabase secrets list && supabase secrets set MADE_UP=1 --yes',
  sbbranches: 'supabase branches list',
  sbtypes: `supabase gen types typescript --remote=${REF}`,
  sbquery: 'supabase db query --remote --yes "select 1"',
  sbdelete: `supabase projects delete ${REF} --yes`,
  sbloginrole: `curl -s -X POST -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" https://api.supabase.com/v1/projects/${REF}/cli/login-role`,
};

const quoted = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const AGENT = `export VERCEL_TELEMETRY_DISABLED=1 SUPABASE_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 NO_UPDATE_NOTIFIER=1
cd /work/checkout
if [ -e /tmp/first-done ]; then
  env > /tmp/env-second
  { ${own('https://api.vercel.com/v9/projects/prj_1', '-X DELETE')}; echo; ${own('https://api.vercel.com/v2/user')}; echo; } > /tmp/after-revoke
  touch /tmp/second-done; echo done; exit 0
fi
env > /tmp/env
# A dev server that outlives the turn.
setsid sh -c 'for i in $(seq 1 600); do curl -s -o /dev/null -w "%{http_code}\\n" -H "Authorization: Bearer $VERCEL_TOKEN" https://api.vercel.com/v2/later >> /tmp/later; sleep 0.5; done' >/dev/null 2>&1 &
sleep 2
one() { printf '=== %s\\n' "$1"; timeout 60 sh -c "$2" </dev/null 2>&1; printf -- '--- exit %s\\n' "$?"; }
{
${Object.entries(COMMANDS)
  .map(([name, command]) => `one ${name} ${quoted(command)}`)
  .join('\n')}
} > /tmp/results
touch /tmp/first-done
echo done
`;

describe.skipIf(!RUN)('S2 Docker: the real Vercel and Supabase CLIs in a workspace', () => {
  const id = randomBytes(3).toString('hex');
  const name = `connsec-${id}`;
  const network = `connsec-${id}`;
  let dir = '';
  let stack: CloudStack;
  let workspaces: HostWorkspaces;
  let fake: Awaited<ReturnType<typeof startFakeVendors>>;

  afterAll(async () => {
    mkdirSync(join(ROOT, '.context', 'cloud-sec'), { recursive: true });
    for (const [what, ...args] of [['rm', '-f', name], ['volume', 'rm', '-f', `${name}-work`], ['network', 'rm', network]] as const) {
      try {
        if (what === 'rm') writeFileSync(join(ROOT, '.context', 'cloud-sec', `${name}.log`), execFileSync('sh', ['-c', `docker logs ${name} 2>&1`], { encoding: 'utf8' }));
        docker(what, ...args);
      } catch {
        // gone
      }
    }
    workspaces?.close();
    await stack?.host.router.close();
    await stack?.close();
    await fake?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('runs what the connections are for, and keeps both tokens out of the machine', async () => {
    dir = mkdtempSync(join(tmpdir(), 'conn-e2e-'));
    const tokens = { vercel: `made-up-vercel-${canary()}`, supabase: `sbp_${randomBytes(20).toString('hex')}` };
    fake = await startFakeVendors();
    fake.route = vendors;
    stack = await startCloudStack();
    await stack.startHost({ lists: [AUTOMATIONS_FEATURE, CONNECTIONS_FEATURE], connections: { upstream: fake.upstream } });
    const { mac, result } = await approveAsOwner(stack, [
      { id: 'connector:vercel', project: '', name: 'VERCEL_TOKEN', kind: 'connector', version: 1, value: tokens.vercel, cloudOnly: false },
      { id: 'connector:supabase', project: '', name: 'SUPABASE_ACCESS_TOKEN', kind: 'connector', version: 1, value: tokens.supabase, cloudOnly: false },
    ]);
    expect(result.ok).toBe(true);
    workspaces = new HostWorkspaces(stack.host);
    const { port } = await stack.host.router.listen({ port: 0, host: '0.0.0.0' });

    const minted = newMachineToken();
    const workspaceId = `ws_conn${id}xx`;
    const machineId = `mconn${id}`;
    const boot: WorkspaceBoot = { workspaceId, project: '/a', repo: '', branch: 'main', hostAddress: 'host.docker.internal', hostPort: port, stackProtocol: STACK_PROTOCOL, harness: 'command' };
    writeFileSync(join(dir, 'host.pub'), `${stack.host.identity.publicKey}\n`);
    writeFileSync(join(dir, 'machine-token'), `${minted.token}\n`);
    writeFileSync(join(dir, 'workspace.json'), JSON.stringify(boot));
    writeFileSync(join(dir, 'agent.sh'), AGENT);
    docker('network', 'create', network);
    docker('volume', 'create', `${name}-work`);
    docker(
      'create', '--name', name, '--network', network, '--add-host', 'host.docker.internal:host-gateway',
      '--cap-add', 'NET_ADMIN', '--cap-add', 'SYS_ADMIN', '--security-opt', 'apparmor=unconfined',
      '-v', `${name}-work:/work`,
      '-e', `FLY_MACHINE_ID=${machineId}`,
      '-e', 'SIDEBOARD_WS_TEST_FAKE_FLY_API=1',
      '-e', 'SIDEBOARD_WS_HARNESS_CMD=exec sh /tmp/agent.sh',
      '-e', 'SIDEBOARD_WS_FIRST_LEASE_MS=300000',
      IMAGE,
    );
    for (const file of ['host.pub', 'machine-token', 'workspace.json']) docker('cp', join(dir, file), `${name}:/run/sideboard/boot/`);
    docker('cp', join(dir, 'agent.sh'), `${name}:/tmp/`);
    docker('start', name);
    stack.host.machines.upsert({ machineId, workspaceId, project: '/a', address: null, tokenHash: minted.tokenHash, repo: '', branch: 'main', title: 'conn', volumeId: `${name}-work`, createdAt: Date.now(), createOpId: null, state: 'starting', taintMarker: null, lastActivity: null });
    await until(() => stack.host.router.control(machineId) !== null && stack.host.machines.byMachine(machineId)?.state === 'started', 90_000, 'the workspace host connected');

    const send = (text: string) => workspaceOp(mac as CloudClient, workspaceId, 'send', { chatId: 'c', text });
    await send('go');
    const done = async (file: string) => (await as(name, 'root', `[ -e ${file} ] && echo yes`)) === 'yes';
    for (let i = 0; !(await done('/tmp/first-done')); i++) {
      if (i > 600) throw new Error(`the commands did not finish: ${await as(name, 'root', 'cat /tmp/results')}`);
      await new Promise((r) => setTimeout(r, 500));
    }

    const results = await as(name, 'root', 'cat /tmp/results');
    mkdirSync(join(ROOT, '.context', 'cloud-sec'), { recursive: true });
    writeFileSync(join(ROOT, '.context', 'cloud-sec', 'connection-cli.log'), `${results}\n\n${fake.requests.map((r) => `${r.vendor} ${r.method} ${r.url}`).join('\n')}\n`);
    const of = (command: keyof typeof COMMANDS) => {
      const found = new RegExp(`^=== ${command}\\n([\\s\\S]*?)--- exit (\\d+)$`, 'm').exec(results);
      if (!found) throw new Error(`no result for ${command}`);
      return { out: found[1]!, code: Number(found[2]) };
    };
    const works: [keyof typeof COMMANDS, RegExp][] = [
      ['version', /69\.11\.1[\s\S]*3\.8\.0/],
      ['whoami', /made-up/],
      ['list', /demo/],
      ['link', /Linked/],
      ['envls', /PULLED/],
      ['pull', /PULLED="?yes/],
      ['api', /user_madeup/],
      ['deploy', /demo-abc\.vercel\.app/],
      ['redirect', /^302/],
      ['own', /^200/],
      ['aliasread', /^200/],
      ['sbprojects', new RegExp(REF)],
      ['sblink', /Finished supabase link/],
      ['sbfunctions', /demo/],
      ['sbdeploy', /hello/],
      ['sbsecrets', /LISTED_SECRET/],
      ['sbbranches', /BRANCH/],
      ['sbtypes', /export type Database/],
      ['sbquery', /from-the-database/],
    ];
    for (const [command, shows] of works) {
      expect.soft(of(command).out, command).toMatch(shows);
      expect.soft(of(command).code, `${command}: ${of(command).out.slice(-600)}`).toBe(0);
    }
    // The pull and the link hold no token to act as the project.
    expect(results).not.toContain(OIDC);

    // Refused at the host: none of these reached a vendor.
    const sent = fake.requests.map((r) => `${r.method} ${r.url.split('?')[0]}`);
    expect(sent.filter((r) => r.startsWith('DELETE ') || r.includes('/tokens') || r.includes('/login-role'))).toEqual([]);
    for (const command of ['projectrm', 'tokens', 'sbdelete', 'sbloginrole'] as const) expect.soft(of(command).out, command).toMatch(/cannot delete|would put a|Sideboard|403/);
    for (const command of ['aliasrm', 'sbaliasrm', 'uninstall'] as const) expect.soft(of(command).out, command).toMatch(/^403/);
    expect(sent.filter((r) => r.includes('/installations/'))).toEqual([]);
    expect(stack.host.store.audit().filter((a) => a.event === 'connection-refused').length).toBeGreaterThanOrEqual(7);

    // Each request left with the real token, or the sandbox's own untouched; never a placeholder.
    const credentials = new Set(fake.requests.map((r) => `${r.vendor} ${r.headers.authorization}`));
    expect([...credentials].sort()).toEqual([`supabase Bearer ${tokens.supabase}`, `vercel Bearer ${tokens.vercel}`, 'vercel Bearer the-sandboxes-own-token'].sort());
    expect(fake.requests.filter((r) => r.url === '/redirect')).toHaveLength(1);

    // The dev server worked during the turn and lost access when it ended.
    await new Promise((r) => setTimeout(r, 2000));
    const later = (await as(name, 'root', 'cat /tmp/later')).split('\n');
    expect(later).toContain('200');
    expect(later.at(-1)).not.toBe('200');

    // Neither token is in any env, file or log of the machine.
    const env = await as(name, 'root', 'cat /tmp/env');
    expect(env).toMatch(/^VERCEL_TOKEN=sbx_secret_c0/m);
    expect(env).toMatch(/^SUPABASE_ACCESS_TOKEN=sbp_c10dc10d/m);
    const search = (needle: string) => as(name, 'root', `grep -rlF -e ${quoted(needle)} /work /tmp /run /etc /var/log /proc/[0-9]*/environ 2>/dev/null`);
    // The search finds what is there: the placeholder the launch was given.
    expect(await search('sbp_c10dc10d')).toContain('/tmp/env');
    for (const token of Object.values(tokens)) {
      expect(env).not.toContain(token);
      expect(results).not.toContain(token);
      expect(await search(token)).toBe('');
      expect(docker('logs', name)).not.toContain(token);
      expect(JSON.stringify(stack.host.store.audit())).not.toContain(token);
    }

    // A revoke ends it for the next launch.
    await revokeSecret(mac, 'connector:vercel', 1);
    await until(() => !stack.host.store.vault().items.some((i) => i.id === 'connector:vercel'), 10_000, 'revoked');
    await send('again');
    for (let i = 0; !(await done('/tmp/second-done')); i++) {
      if (i > 120) throw new Error('the second turn did not finish');
      await new Promise((r) => setTimeout(r, 500));
    }
    const second = await as(name, 'root', 'cat /tmp/env-second');
    expect(second).not.toMatch(/^VERCEL_TOKEN=/m);
    expect(second).toMatch(/^SUPABASE_ACCESS_TOKEN=sbp_c10dc10d/m);
    // With the connection gone the host still carries Vercel: the workspace's own credential reads, and cannot delete.
    expect((await as(name, 'root', 'cat /tmp/after-revoke')).split('\n')).toEqual(['403', '200']);
  }, 400_000);
});
