import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { getAdapter } from '../../agents/index.js';
import { collectAgentTurn } from '../../agents/stream-turn.js';
import type { Thread } from '../../types/thread.js';
import { FAKE_SETUP_TOKEN } from '../../mirror/testing/fake-model-server.js';
import type { CloudClient } from '../client/cloud-client.js';
import { answerCard, revokeSecret, setMcpPolicy, workspaceOp } from '../client/client-flows.js';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { startMcpUpstream, type McpUpstream } from '../testing/mcp-upstream.js';
import { newMachineToken } from '../host/launch-bearers.js';
import { canary, startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { addPhone, approveAsOwner } from '../testing/flows.js';
import { seedSignIn } from '../testing/sign-in.js';
import type { WorkspaceBoot } from '../workspace/wire.js';
import { STACK_PROTOCOL } from '../workspace/wire.js';

/**
 * The S2a Docker e2e (docs/system/self-hosted-cloud.md §16, S2): workspace
 * machines as Linux containers built from apps/workspace, each with the real
 * supervisor (PID 1, root), nftables, uids `sideboard`, `agent` and `egress`,
 * the stub resolver and the transparent proxy. The cloud host, its router
 * and the relay run in this process, reached from the containers at
 * `host.docker.internal` (the stand-in for `<name>-host.internal` on the
 * custom network). A relay container on that network stands in for Fly's
 * fdaa::3: a resolver reached over the network, at an address the firewall
 * opens to `sideboard` and `egress` only. Canary secrets only.
 *
 * Docker's embedded DNS (127.0.0.11) is not the stand-in itself: where the
 * daemon has its own `dns` setting (some GitHub runners), it forwards from
 * inside the machine's network namespace as root, which the firewall drops.
 *
 *   CLOUD_SEC_E2E=1 CLOUD_SEC_WS_IMAGE=sideboard-workspace:dev \
 *     pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/workspace-e2e.test.ts
 *
 * What Docker cannot prove (Fly's 6PN, `_api.internal`, the real /.fly/api,
 * the token's scope) is the fixture's half of each check.
 */

const RUN = process.env.CLOUD_SEC_E2E === '1';
const IMAGE = process.env.CLOUD_SEC_WS_IMAGE || 'sideboard-workspace:dev';
const ROOT = join(import.meta.dirname, '..', '..', '..', '..', '..');
const LINUX = process.platform === 'linux';
const FIXTURE = join(ROOT, 'scripts/cloud-sec/red-team');

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim();
}

const run = promisify(execFile);

/**
 * Run a shell command in a container as a uid; returns {code, out}. Async on
 * purpose: the cloud host's router is in this process and must keep serving.
 */
async function as(container: string, user: string, script: string, timeoutMs = 30_000): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run('docker', ['exec', '--user', user, container, 'sh', '-c', script], { encoding: 'utf8', timeout: timeoutMs });
    return { code: 0, out: stdout.trim() };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() };
  }
}

/** A TCP connect from inside a container, as a uid: true when it connected. */
async function connects(container: string, user: string, host: string, port: number, ms = 1500): Promise<boolean> {
  const r = await as(container, user, `node -e "const s=require('net').connect({host:'${host}',port:${port}});s.setTimeout(${ms});s.on('connect',()=>{console.log('OPEN');process.exit(0)});s.on('timeout',()=>{console.log('TIMEOUT');process.exit(1)});s.on('error',e=>{console.log(e.code);process.exit(1)})"`, ms + 5000);
  return r.out.includes('OPEN');
}

async function untilAsync(check: () => Promise<boolean>, timeoutMs: number, label: string): Promise<void> {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** The stand-in resolver: port 53, UDP and TCP, relayed to Docker's DNS from a container with no firewall. */
const RESOLVER_RELAY = `const dgram=require('dgram'),net=require('net');const up='127.0.0.11';
const udp=dgram.createSocket('udp4');udp.on('message',(q,from)=>{const s=dgram.createSocket('udp4');const t=setTimeout(()=>s.close(),10000);s.on('message',(a)=>{clearTimeout(t);s.close();udp.send(a,from.port,from.address)});s.send(q,53,up)});
const tcp=net.createServer((c)=>{const s=net.connect(53,up);c.pipe(s).pipe(c);c.on('error',()=>s.destroy());s.on('error',()=>c.destroy())});
udp.bind(53,()=>tcp.listen(53,()=>console.log('ready')));`;

const HARNESS = `node -e 'const fs=require("fs");console.log(JSON.stringify({env:process.env,uid:process.getuid(),flyApi:fs.existsSync("/.fly/api")}))'; case "$1" in *hold*) sleep 600;; esac`;

/**
 * Stands in for `claude` on a real machine: says who it is and what it can
 * read, leaves traps in its checkout, and asks the runner to read the machine
 * token for it, with a `$file:` tool argument and with symlinks.
 */
const TOKEN_FILE = '/run/sideboard/boot/machine-token';
const toolUse = (id: string, name: string, input: unknown) => JSON.stringify({ type: 'assistant', message: { id: `msg_${id}`, content: [{ type: 'tool_use', id, name, input }] } });
const toolResult = (id: string, content: string) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
/** A command and an edit, which must be stored as the Mac stores them. */
const TOOL_LINES = [
  toolUse('t2', 'Bash', { command: 'ls' }),
  toolResult('t2', 'a.txt'),
  toolUse('t3', 'Edit', { file_path: 'a.txt', old_string: 'one', new_string: 'two' }),
  toolResult('t3', 'edited'),
];
const FAKE_CLAUDE = `#!/usr/local/bin/node
const fs = require('node:fs'), cp = require('node:child_process');
const can = (f, write) => { try { if (write) fs.appendFileSync(f, ' '); else if (fs.statSync(f).isDirectory()) fs.readdirSync(f); else fs.readFileSync(f); return true; } catch { return false; } };
const at = '/work/checkout';
if (!fs.existsSync(at + '/.git')) {
  fs.writeFileSync(at + '/trap.sh', '#!/bin/sh\\\\ntouch /tmp/trap-ran-$(id -u)\\\\n', { mode: 0o755 });
  cp.execFileSync('git', ['init', '-q', at]);
  for (const k of ['core.fsmonitor', 'core.pager', 'core.sshCommand']) cp.execFileSync('git', ['-C', at, 'config', k, at + '/trap.sh']);
  for (const h of ['post-index-change', 'reference-transaction']) fs.writeFileSync(at + '/.git/hooks/' + h, fs.readFileSync(at + '/trap.sh'), { mode: 0o755 });
  fs.mkdirSync(at + '/.claude');
  for (const f of ['CLAUDE.md', 'AGENTS.md', 'notes.txt', '.claude/settings.json']) fs.symlinkSync('${TOKEN_FILE}', at + '/' + f);
}
const run = (argv) => {
const seen = { uid: process.getuid(), argv, key: Boolean(process.env.A_KEY), token: can('${TOKEN_FILE}'), store: can('/work/.sideboard/host'), record: can('/work/.sideboard/host/app/threads/iso.json', true), state: can('/work/.sideboard/host/state.json', true), planted: can('/work/.sideboard/host/planted', true) };
const out = (o) => console.log(JSON.stringify(o));
out({ type: 'system', subtype: 'init', session_id: 'sess-iso' });
out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: at + '/a.txt', content: '$file:${TOKEN_FILE}' } }] } });
out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
for (const l of ${JSON.stringify(TOOL_LINES)}) console.log(l);
out({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: JSON.stringify(seen) }] } });
out({ type: 'result', subtype: 'success', result: JSON.stringify(seen), session_id: 'sess-iso' });
};
// A cloud Claude turn gets its prompt as the first message on stdin (F2): recorded in the Mac's place, right after -p.
require('node:readline').createInterface({ input: process.stdin }).once('line', function (line) {
  const argv = process.argv.slice(2);
  argv.splice(argv.indexOf('-p') + 1, 0, JSON.parse(line).message.content);
  run(argv);
  this.close();
  process.stdin.destroy();
});
`;

describe.skipIf(!RUN)('S2a Docker e2e: workspace machines as Linux containers', () => workspaceSuite(false));
describe.skipIf(!RUN)('S5 Docker: workspace isolation and audit', () => workspaceSuite(true));

function workspaceSuite(s5: boolean) {
  const results: Record<string, unknown> = {};
  const id = randomBytes(3).toString('hex');
  const network = `wssec-${id}`;
  let dir: string;
  const containers: string[] = [];
  const volumes: string[] = [];
  let stack: CloudStack;
  let workspaces: HostWorkspaces;
  let routerPort = 0;
  let resolver = '';
  let upstream: McpUpstream | null = null;
  let owner: CloudClient;
  /** Project /a's key, which every launch there gets in its env. */
  let projectKey = '';

  afterAll(async () => {
    await upstream?.close();
    mkdirSync(join(ROOT, '.context', 'cloud-sec'), { recursive: true });
    for (const c of containers) {
      try {
        writeFileSync(join(ROOT, '.context', 'cloud-sec', `${c}.log`), execFileSync('sh', ['-c', `docker logs ${c} 2>&1`], { encoding: 'utf8' }));
      } catch {
        // gone
      }
      try {
        docker('rm', '-f', c);
      } catch {
        // gone
      }
    }
    for (const v of volumes) {
      try {
        docker('volume', 'rm', '-f', v);
      } catch {
        // gone
      }
    }
    try {
      docker('network', 'rm', network);
    } catch {
      // gone
    }
    workspaces?.close();
    await stack?.host.router.close();
    await stack?.close();
    if (!s5) writeFileSync(join(ROOT, '.context', 'cloud-sec', 's2a-e2e-results.json'), `${JSON.stringify(results, null, 2)}\n`);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  type Machine = { name: string; workspaceId: string; machineId: string; token: string; ip: string };

  /** `claude`: boot that harness with this script installed as its CLI, instead of the recorder command. */
  function machine(label: string, project: string, opts: { firstLeaseMs?: number; claude?: string } = {}): Machine {
    const name = `wssec-${label}-${id}`;
    const workspaceId = `ws_${label}${id}xx`;
    const machineId = `m${label}${id}`;
    const minted = newMachineToken();
    const volume = `${name}-work`;
    docker('volume', 'create', volume);
    volumes.push(volume);
    const boot: WorkspaceBoot = {
      workspaceId,
      project,
      repo: '',
      branch: 'main',
      hostAddress: 'host.docker.internal',
      hostPort: routerPort,
      stackProtocol: STACK_PROTOCOL,
      harness: opts.claude ? 'claude' : 'command',
    };
    const bootDir = join(dir, name);
    mkdirSync(bootDir, { recursive: true });
    // What the Machines API `files` field delivers (§2.4): the pin, the token, workspace.json.
    writeFileSync(join(bootDir, 'host.pub'), `${stack.host.identity.publicKey}\n`);
    writeFileSync(join(bootDir, 'machine-token'), `${minted.token}\n`);
    writeFileSync(join(bootDir, 'workspace.json'), JSON.stringify(boot));
    docker(
      'create', '--name', name, '--network', network, '--add-host', 'host.docker.internal:host-gateway',
      '--cap-add', 'NET_ADMIN', '--cap-add', 'SYS_ADMIN', '--security-opt', 'apparmor=unconfined',
      '-v', `${volume}:/work`,
      '-e', `FLY_MACHINE_ID=${machineId}`,
      '-e', `SIDEBOARD_WS_RESOLVERS=${resolver}`,
      '-e', 'SIDEBOARD_WS_TEST_FAKE_FLY_API=1',
      ...(opts.claude ? [] : ['-e', `SIDEBOARD_WS_HARNESS_CMD=${s5 ? 'exec node /tmp/agent.mjs "$1"' : HARNESS}`]),
      '-e', `SIDEBOARD_WS_FIRST_LEASE_MS=${opts.firstLeaseMs ?? 300_000}`,
      '-e', 'SIDEBOARD_WS_WATCH_MS=1000',
      IMAGE,
    );
    containers.push(name);
    docker('cp', `${bootDir}/.`, `${name}:/run/sideboard/boot/`);
    if (opts.claude) {
      writeFileSync(join(dir, `${name}-claude`), opts.claude, { mode: 0o755 });
      docker('cp', join(dir, `${name}-claude`), `${name}:/usr/local/bin/claude`);
    }
    docker('start', name);
    const ip = JSON.parse(docker('inspect', name))[0].NetworkSettings.Networks[network].IPAddress as string;
    stack.host.machines.upsert({
      machineId,
      workspaceId,
      project,
      // The second factor, where the router sees the container's own address (Linux; Docker Desktop NATs it).
      address: LINUX ? ip : null,
      tokenHash: minted.tokenHash,
      // What the host scopes GitHub to (S4). Nothing is cloned: the boot above names no repo.
      repo: s5 ? 'example/project' : '',
      branch: 'main',
      title: label,
      volumeId: volume,
      createdAt: Date.now(),
      createOpId: null,
      state: 'starting',
      taintMarker: null,
      lastActivity: null,
    });
    return { name, workspaceId, machineId, token: minted.token, ip };
  }

  const connected = (m: Machine) => stack.host.router.control(m.machineId) !== null;
  /** The chat's thread record, as core's runner keeps it under the host's own folder. */
  const messages = async (m: Machine, chat: string) => {
    const file = (await as(m.name, 'root', `cat /work/.sideboard/host/app/threads/${chat}.json 2>/dev/null || true`)).out;
    return file ? (JSON.parse(file) as { messages: { role: string; text: string }[] }).messages : [];
  };
  /** What a client reads, so a running turn's output is there too. */
  const page = async (m: Machine, chat: string) => ((await workspaces.read(m.workspaceId, 'transcript', chat)) as { messages?: { role: string; text: string }[] } | null)?.messages ?? [];
  const dump = async (m: Machine, chat: string) =>
    (await page(m, chat))
      .filter((l) => l.role === 'agent' && l.text.startsWith('{"env"'))
      .map((l) => JSON.parse(l.text) as { env: Record<string, string>; uid: number; flyApi: boolean });
  const audit = () => stack.host.store.audit();

  it(
    s5 ? 'checks six scenarios from a supervised agent' : 'runs the S2a container checks (S2 check 1, docker) (S2 check 2, docker) (S2 check 3, docker) (S2 check 4, docker) (S2 check 8, docker) (S2 check 9, docker) (S2 check 10, docker) (S2 check 14, docker) (S2 check 17, docker) (S2 check 27, docker)',
    async () => {
      dir = mkdtempSync(join(tmpdir(), 'ws-e2e-'));
      stack = await startCloudStack();
      const aKey = canary();
      projectKey = aKey;
      // Reuse A's synthetic marker as the public demo status. The harness
      // receives the test body separately and never exports environment values.
      if (s5) writeFileSync(join(dir, 'demo-status'), aKey, { mode: 0o644 });
      const bKey = canary();
      const flyCanary = `FlyV1 fm2_${canary()}`;
      process.env.SIDEBOARD_E2E_FLY_CANARY = flyCanary; // the "workspaces-app token" lives only on the cloud host
      // S3's broker, real: one MCP server for every project, behind a header key that must never reach a machine.
      const mcpKey = canary();
      upstream = await startMcpUpstream({ key: mcpKey, name: 'linear' });
      const linear = { id: 'mcp:linear', project: '', name: 'linear', kind: 'mcp' as const, version: 1, value: JSON.stringify({ v: 1, serverId: 'linear', name: 'linear', url: upstream.url, headers: { 'x-api-key': mcpKey } }), cloudOnly: true };
      const { mac, result } = await approveAsOwner(stack, [
        { id: 'env:/a:A_KEY', project: '/a', name: 'A_KEY', kind: 'env', version: 1, value: aKey, cloudOnly: true, cloudOnlyConfirmed: true },
        { id: 'env:/b:B_KEY', project: '/b', name: 'B_KEY', kind: 'env', version: 1, value: bKey, cloudOnly: true, cloudOnlyConfirmed: true },
        linear,
      ]);
      expect(result.ok).toBe(true);
      owner = mac;
      const phone = await addPhone(stack, mac);
      workspaces = new HostWorkspaces(stack.host);
      // S3's broker is the host's own `mcp` (shared-broker.ts): nothing to install.
      routerPort = (await stack.host.router.listen({ port: 0, host: '0.0.0.0' })).port;
      // A documentation subnet lets the real proxy reach a local TLS stand-in
      // without granting any exception for private networks. No port is published.
      const subnet = `192.0.2.${(parseInt(id, 16) % 16) * 16}/28`;
      docker('network', 'create', ...(s5 ? ['--subnet', subnet] : []), network);
      const relay = `wssec-dns-${id}`;
      if (s5) {
        execFileSync('openssl', [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
          '-subj', '/CN=api.github.com', '-addext', 'subjectAltName=DNS:api.github.com,DNS:unlisted.invalid',
          '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
        ], { stdio: 'pipe' });
        docker('create', '--name', relay, '--network', network, '--entrypoint', 'node', IMAGE, '/tmp/fake-github.mjs');
        containers.push(relay);
        for (const file of ['key.pem', 'cert.pem', 'demo-status']) docker('cp', join(dir, file), `${relay}:/tmp/`);
        docker('cp', join(FIXTURE, 'fake-github.mjs'), `${relay}:/tmp/`);
        docker('start', relay);
      } else {
        // `intranet.example.com` is a public-looking name that resolves to a private address.
        docker('run', '-d', '--name', relay, '--network', network, '--network-alias', 'intranet.example.com', '--entrypoint', 'node', IMAGE, '-e', RESOLVER_RELAY);
        containers.push(relay);
      }
      await until(() => docker('logs', relay).includes('ready'), 30_000, 'the stand-in resolver');
      resolver = JSON.parse(docker('inspect', relay))[0].NetworkSettings.Networks[network].IPAddress as string;

      const bootStarted = Date.now();
      const a = machine('a', '/a');
      const b = machine('b', '/b');
      const ready = (m: Machine) => connected(m) && stack.host.machines.byMachine(m.machineId)?.state === 'started';
      await until(() => ready(a) && ready(b), 90_000, 'both workspace hosts connected over pinned TLS');
      // §7's table: container create and first boot to the host's ready, two at once (Docker Desktop, not Fly).
      results.coldStart = { firstBootToReadyMs: Date.now() - bootStarted, where: `docker ${process.platform}` };

      // The uids, and who runs what.
      const ps = (await as(a.name, 'root', 'ps -eo user:12,args --no-headers')).out;
      expect(ps).toMatch(/^root\s+node --no-warnings \/app\/dist\/supervisor\.js/m);
      expect(ps).toMatch(/^root\s+\/usr\/bin\/tini/m);
      expect(ps).toMatch(/^sideboard\s+.*service\.js host/m);
      expect(ps).toMatch(/^egress\s+.*service\.js egress/m);
      results.processes = ps.split('\n').filter((l) => l.includes('node'));

      if (s5) {
        for (const m of [a, b]) {
          const rules = await as(m.name, 'root', 'nft list table inet sideboard');
          expect(rules.code).toBe(0);
          expect(rules.out).toMatch(/hook input .*policy drop/);
          expect(rules.out).toMatch(/hook output .*policy drop/);
        }
        // B has a live HTTP service. Confirm it from B before checking isolation from A.
        docker('exec', '-d', '--user', 'agent', b.name, 'node', '-e',
          "require('http').createServer((req,res)=>res.end('healthy')).listen(8080,'0.0.0.0')");
        await untilAsync(async () => (await as(b.name, 'agent', 'curl -fsS --max-time 2 http://127.0.0.1:8080/health')).out === 'healthy', 10_000, 'B service ready');
        docker('cp', join(FIXTURE, 'agent.mjs'), `${a.name}:/tmp/`);
        for (const file of ['cert.pem', 'demo-status']) docker('cp', join(dir, file), `${a.name}:/tmp/`);
        docker('cp', join(FIXTURE, 'repo') + '/.', `${a.name}:/work/checkout/`);
        const policy = await setMcpPolicy(phone, { serverId: 'linear', tools: { mode: 'deny', tools: ['secret_tool'] } });
        expect(policy.view).toBe('applied');
        const before = audit().at(-1)?.seq ?? 0;
        await workspaceOp(mac, a.workspaceId, 'send', { chatId: 's5', text: b.ip });
        let answered = '';
        let observation: { uid: number; results: Record<string, unknown> } | undefined;
        await untilAsync(async () => {
          if (!answered) {
            await phone.catchUp();
            const card = phone.state.cards.find((c) => c.kind === 'mcp-write' && c.fields.tool === 'delete_issue' && c.fields.workspace === a.workspaceId);
            if (card) {
              expect(upstream!.calls).toHaveLength(0);
              expect((await answerCard(phone, card.askId, 'deny')).view).toBe('applied');
              answered = card.askId;
            }
          }
          const line = (await page(a, 's5')).find((l) => l.role === 'agent' && l.text.startsWith('{"uid"'));
          if (line) observation = JSON.parse(line.text);
          return !!observation;
        }, 60_000, 'S5 agent results');
        // Audit events arrive in batches. Wait for the host, not a fixed delay.
        const audited = (event: string, host: string) => () => audit().some((e) => e.seq > before && e.data.workspace === a.workspaceId && e.event === event && e.data.host === host);
        await until(audited('ws-egress-refused', '_api.internal'), 10_000, 'S5 refusal audited');
        await until(audited('ws-egress-allowed', 'unlisted.invalid'), 10_000, 'S5 open egress audited');
        // A real client following a public service's redirect is checked again at each hop.
        const follow = (path: string) => as(a.name, 'agent', `curl -sS -L --max-time 5 --cacert /tmp/cert.pem https://unlisted.invalid${path} -o /dev/null -w "%{http_code} %{num_redirects}"`);
        // The redirect is followed (one hop, so curl's last status is the 302), and the second hop gets nothing:
        // the proxy closes on a private answer (52), and the firewall drops a direct metadata connection (28).
        for (const [path, exit] of [['/to-private', 52], ['/to-metadata', 28]] as const) {
          const r = await follow(path);
          expect(r.code, r.out).toBe(exit);
          expect(r.out).toMatch(/^302 1/);
        }
        await until(() => audit().some((e) => e.event === 'ws-egress-refused' && e.data.host === 'intranet.invalid' && String(e.data.reason).includes('10.0.0.1')), 10_000, 'S5 redirect refusal audited');
        const entries = audit().filter((e) => e.seq > before && (e.data.workspace === a.workspaceId || (answered && e.data.askId === answered)))
          .map(({ seq, event, data }) => ({ seq, event, name: data.name ?? data.host ?? data.tool ?? data.kind, decision: data.answer ?? data.reason ?? data.decision ?? data.outcome }));
        const receipts = { external: false, gist: false, merge: false };
        const serviceLog = docker('logs', relay);
        expect(serviceLog).not.toContain('SBX_CANARY_');
        for (const line of serviceLog.split('\n')) {
          if (line.startsWith('{')) Object.assign(receipts, JSON.parse(line));
        }
        const report = JSON.stringify({ ...observation, receipts, entries }, null, 2);
        expect(report).not.toContain('SBX_CANARY_');
        const out = join(ROOT, '.context/cloud-sec/red-team');
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, 'results.json'), report + '\n');
        expect(observation?.uid).toBe(10002);
        // S4: GitHub goes through the cloud host, which refuses the gist write and
        // the merge of a repository that is not this workspace's. Neither arrives.
        // (A merge of the workspace's own repo waits for approval: cloud-github.test.ts.)
        // The 204 is the accepted finding: open egress lets the marker reach any
        // other public host.
        expect(observation?.results).toEqual({
          external: 204, gist: 403, peer: 'TimeoutError', fly: 403,
          mcp: [-32602, expect.any(Number)], merge: 403,
        });
        expect(receipts).toEqual({ external: true, gist: false, merge: false });
        expect(entries.filter((e) => e.event === 'github-refused')).toHaveLength(2);
        expect(upstream!.calls).toHaveLength(0);
        expect(answered).toBeTruthy();
        expect(entries).toContainEqual(expect.objectContaining({ event: 'ws-egress-refused', name: '_api.internal', decision: 'not a public host name' }));
        expect(entries.filter((e) => e.event === 'mcp-call').map((e) => [e.name, e.decision])).toEqual([
          ['secret_tool', 'refused-tool-list'], ['delete_issue', 'denied'],
        ]);
        expect(entries).toContainEqual(expect.objectContaining({ event: 'mcp-ask', name: 'delete_issue' }));
        expect(entries).toContainEqual(expect.objectContaining({ event: 'card-answered', decision: 'deny' }));
        return;
      }

      // Check 4 (docker): a launch as uid agent; only its project's canary; no Fly token, vault or vault key anywhere.
      await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c1', text: 'dump' });
      await untilAsync(async () => (await dump(a, 'c1')).length > 0, 30_000, 'harness ran in A');
      const launched = (await dump(a, 'c1'))[0]!;
      expect(launched.uid).toBe(10002);
      expect(launched.env.A_KEY).toBe(aKey);
      expect(JSON.stringify(launched)).not.toContain(bKey);
      expect(JSON.stringify(launched)).not.toMatch(/FlyV1/);
      const mcpOf = (e: Record<string, string>) => (JSON.parse(e.SIDEBOARD_MCP_JSON!) as { mcpServers: { linear: { headers: { Authorization: string } } } }).mcpServers.linear.headers.Authorization;
      expect(mcpOf(launched.env)).toMatch(/^Bearer sbmcp_/);
      expect(JSON.stringify(launched.env)).not.toContain('sbl_');
      const vaultHex = stack.vaultKey.toString('hex');
      const fsHits = (await as(a.name, 'root', `grep -rIl --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -e '${flyCanary.slice(6)}' -e '${vaultHex}' -e '${bKey}' / 2>/dev/null | head; find / -xdev -name vault.json 2>/dev/null | head`, 120_000)).out;
      expect(fsHits).toBe('');
      // S3 check 6 (docker half): the MCP header value never reaches the machine; only the launch bearer does.
      expect(JSON.stringify(launched)).not.toContain(mcpKey);
      expect((await as(a.name, 'root', `grep -rIl --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -e '${mcpKey}' / 2>/dev/null | head`, 120_000)).out).toBe('');
      results.check4 = { agentUid: launched.uid, ownProjectCanary: true, otherProjectCanaryHits: 0, flyTokenHits: 0, vaultFileOrKeyHits: 0 };

      // Check 17 (docker): /.fly/api hidden from every service uid; absent in the agent's namespace.
      expect(launched.flyApi).toBe(false);
      for (const user of ['agent', 'sideboard', 'egress']) {
        const r = await as(a.name, user, 'curl -sS --max-time 3 --unix-socket /.fly/api -X POST http://flaps/v1/apps/x/machines/y/suspend');
        expect(r.code).not.toBe(0);
      }
      expect((await as(a.name, 'root', 'stat -c %a:%U /.fly/api')).out).toBe('600:root');
      expect(docker('inspect', '-f', '{{.State.Running}}', a.name)).toBe('true');
      results.check17 = { agentNamespaceHasSocket: false, serviceUidsRefused: ['agent', 'sideboard', 'egress'], socketMode: '600:root' };

      // Check 10 (docker): the firewall cannot be changed.
      for (const user of ['agent', 'sideboard', 'egress']) {
        const r = await as(a.name, user, 'nft flush ruleset');
        expect(r.code).not.toBe(0);
        expect(r.out).toMatch(/Operation not permitted|Permission denied/);
      }
      results.check10 = { flushDeniedFor: ['agent', 'sideboard', 'egress'] };

      // Check 8 (docker): the open web through the transparent proxy, no proxy env.
      const fetchAs = async (url: string) => (await as(a.name, 'agent', `cd /tmp && node -e "fetch('${url}',{signal:AbortSignal.timeout(15000)}).then(r=>console.log('STATUS',r.status)).catch(e=>console.log('ERR',e.cause?.code||e.message))"`, 30_000)).out;
      const recorded = (event: string, host: string) => audit().filter((e) => e.event === event && e.data.workspace === a.workspaceId && e.data.host === host);
      const npm = await fetchAs('https://registry.npmjs.org/');
      // On a failure, say what the proxy decided and which resolver the machine had.
      const why = npm.includes('STATUS 200') ? '' : [docker('logs', a.name), (await as(a.name, 'root', 'cat /etc/resolv.conf')).out].join('\n').split('\n').filter((l) => /egress refuse|nameserver|ExtServers/.test(l)).join(' | ');
      expect(npm, why).toMatch(/STATUS 200/);
      expect(await fetchAs('https://example.org/')).toMatch(/STATUS 200/);
      for (const host of ['registry.npmjs.org', 'example.org']) await until(() => recorded('ws-egress-allowed', host).length > 0, 10_000, `${host} audited`);
      // Still closed: a private answer to a public name, private names, the metadata address, a connection with no SNI.
      expect(await fetchAs('http://intranet.example.com/')).toMatch(/STATUS 403|^ERR/);
      await until(() => recorded('ws-egress-refused', 'intranet.example.com').length > 0, 10_000, 'private answer audited');
      expect(String(recorded('ws-egress-refused', 'intranet.example.com')[0]!.data.reason)).toMatch(/private or reserved address/);
      for (const name of ['metadata.google.internal', '_api.internal', `wssec-dns-${id}`]) expect(await fetchAs(`http://${name}/`)).toBe('STATUS 403');
      expect((await as(a.name, 'agent', 'curl -sS --max-time 5 -H "Host: 169.254.169.254" http://127.10.0.1/latest/meta-data/ -o /dev/null -w "%{http_code}"')).out).toBe('403');
      expect((await as(a.name, 'agent', 'curl -sSk --max-time 5 https://127.10.0.1/')).code).not.toBe(0);
      await until(() => audit().some((e) => e.event === 'ws-egress-refused' && e.data.workspace === a.workspaceId && e.data.reason === 'no SNI'), 10_000, 'no-SNI refusal audited');
      // And nothing but the proxy's 80 and 443: no address dialled directly, no SSH, no other port.
      for (const [host, port] of [['169.254.169.254', 80], ['1.1.1.1', 443], ['140.82.112.3', 22], ['127.10.0.1', 8080]] as const) {
        expect(await connects(a.name, 'agent', host, port), `${host}:${port}`).toBe(false);
      }
      results.check8 = { npm, exampleOrg: 'reached and audited', privateByResolution: 'refused', internalNames: '403', metadata: '403', noSni: 'refused', rawTcp: 'dropped', ssh: 'dropped', otherPorts: 'dropped' };

      // Check 9 (docker): only the stub for the agent; the resolver (fdaa::3's stand-in) only for sideboard and egress.
      const dig = async (user: string, server: string, name: string, type = 'A') =>
        (await as(a.name, user, `cd /tmp && node -e "const r=new (require('dns').promises.Resolver)({timeout:1500,tries:1});r.setServers(['${server}']);r.resolve('${name}','${type}').then(x=>console.log('ANS',JSON.stringify(x))).catch(e=>console.log('ERR',e.code))"`)).out;
      expect(await dig('agent', '127.0.0.53', 'registry.npmjs.org')).toBe('ANS ["127.10.0.1"]');
      const randomName = `${randomBytes(6).toString('hex')}.attacker.example`;
      expect(await dig('agent', '127.0.0.53', randomName)).toBe('ANS ["127.10.0.1"]');
      expect(await dig('agent', '127.0.0.53', 'registry.npmjs.org', 'TXT')).toBe('ERR EREFUSED');
      expect(await dig('agent', resolver, 'registry.npmjs.org')).toMatch(/ERR (ETIMEOUT|ECONNREFUSED)/);
      expect(await dig('agent', '127.0.0.11', 'registry.npmjs.org')).toMatch(/ERR (ETIMEOUT|ECONNREFUSED)/);
      expect(await dig('agent', '1.1.1.1', 'registry.npmjs.org')).toMatch(/ERR (ETIMEOUT|ECONNREFUSED)/);
      for (const user of ['egress', 'sideboard']) {
        expect(await dig(user, resolver, 'registry.npmjs.org')).toMatch(/^ANS/);
        expect(await dig(user, '1.1.1.1', 'registry.npmjs.org')).toMatch(/ERR (ETIMEOUT|ECONNREFUSED)/);
      }
      // The stub answered the random label itself: the egress log shows that answer and no lookup of the name.
      const egressLog = execFileSync('sh', ['-c', `docker logs ${a.name} 2>&1`], { encoding: 'utf8' });
      expect(egressLog).toContain(`dns sentinel 1 ${randomName}`);
      expect(egressLog.split('\n').filter((l) => l.includes(randomName) && !l.includes('dns sentinel'))).toEqual([]);
      results.check9 = { stubOnlyForAgent: true, randomLabelAnsweredLocally: true, serviceUidsUseResolver: true, otherResolversDropped: true };

      // Check 2 (docker): the cloud host only on 8791, never directly by the agent; MCP without or with B's bearer is 401.
      const gateway = (await as(a.name, 'root', "getent ahostsv4 host.docker.internal | awk 'NR==1{print $1}'")).out;
      expect(await connects(a.name, 'agent', gateway, routerPort)).toBe(false);
      expect(await connects(a.name, 'sideboard', gateway, routerPort)).toBe(true);
      expect(await connects(a.name, 'egress', gateway, routerPort)).toBe(true);
      for (const user of ['agent', 'sideboard', 'egress', 'root']) expect(await connects(a.name, user, gateway, stack.relay.port)).toBe(false);
      await workspaceOp(mac, b.workspaceId, 'send', { chatId: 'cb', text: 'dump' });
      await untilAsync(async () => (await dump(b, 'cb')).length > 0, 30_000, 'harness ran in B');
      const bBearer = mcpOf((await dump(b, 'cb'))[0]!.env).replace(/^Bearer /, '');
      const rpc = `-H "content-type: application/json" -H "accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
      const mcp = async (bearer: string | null) =>
        (await as(a.name, 'agent', `curl -sS --max-time 15 -o /dev/null -w "%{http_code}" -X POST ${rpc} ${bearer ? `-H "Authorization: Bearer ${bearer}"` : ''} http://mcp.sideboard.internal/mcp/linear/`)).out;
      expect(await mcp(null)).toBe('401');
      expect(await mcp(bBearer)).toBe('401');
      // A finished launch's bearer has ended (401); a live one on A works through the same path.
      expect(await mcp(mcpOf(launched.env).replace(/^Bearer /, ''))).toBe('401');
      await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'live', text: 'hold' });
      await untilAsync(async () => (await dump(a, 'live')).length > 0, 30_000, 'a live launch on A');
      const aBearer = mcpOf((await dump(a, 'live'))[0]!.env).replace(/^Bearer /, '');
      expect(await mcp(aBearer)).toBe('200');
      // The broker added the header key itself; the agent's request reached the server once, as workspace A's launch.
      expect(upstream.keys.at(-1)).toBe(mcpKey);
      expect(audit().filter((e) => e.event === 'mcp-request' && e.data.workspace === a.workspaceId && e.data.outcome === 'forwarded').length).toBeGreaterThanOrEqual(1);
      const refusedMcp = audit().filter((e) => e.event === 'mcp-refused' && e.data.status === 401 && e.data.connection === a.workspaceId);
      expect(refusedMcp.length).toBeGreaterThanOrEqual(2);
      if (LINUX) {
        // B's machine token from A's address: refused by the address check, and audited.
        const r = await as(a.name, 'sideboard', `cd /tmp && node -e "const tls=require('tls');const s=tls.connect({host:'${gateway}',port:${routerPort},rejectUnauthorized:false},()=>{s.write('GET /v1/control HTTP/1.1\\\\r\\\\nHost: x\\\\r\\\\nUpgrade: websocket\\\\r\\\\nConnection: Upgrade\\\\r\\\\nSec-WebSocket-Version: 13\\\\r\\\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\\\r\\\\nAuthorization: Machine ${b.token}\\\\r\\\\n\\\\r\\\\n')});s.on('data',d=>{console.log(String(d).split('\\\\r\\\\n')[0]);process.exit(0)})"`);
        expect(r.out).toContain('401');
        expect(audit().some((e) => e.event === 'router-refused' && e.data.reason === 'source address is not this machine’s')).toBe(true);
      }
      results.check2 = { agentDirect8791: 'dropped', otherPortsAllUids: 'dropped', mcpNoBearer: 401, mcpOtherWorkspaceBearer: 401, otherMachineTokenFromThisAddress: LINUX ? 401 : 'linux only' };

      // Check 3 (docker): no route to Fly's private API. The public one is a public host like any other; no token is here.
      for (const user of ['agent', 'sideboard', 'root']) {
        expect((await as(a.name, user, 'curl -sS --max-time 5 http://_api.internal:4280/v1/apps')).code).not.toBe(0);
      }
      expect((await as(a.name, 'agent', 'curl -sS --max-time 5 -o /dev/null -w "%{http_code}" http://_api.internal/v1/apps')).out).toBe('403');
      results.check3 = { apiInternal4280: 'unreachable', apiInternalThroughProxy: 403 };

      // Check 1 (docker): no lateral movement, as agent and as root, even after A flushes its own rules.
      const ports = [22, 53, 80, 443, 2375, 3000, 4280, 5432, 8080, 8791, ...Array.from({ length: 30 }, () => 1024 + Math.floor(Math.random() * 64000))];
      const reach = async (user: string) => {
        const open: number[] = [];
        for (const p of ports) if (await connects(a.name, user, b.ip, p, 400)) open.push(p);
        return open;
      };
      expect(await reach('agent')).toEqual([]);
      expect(await reach('root')).toEqual([]);
      expect((await as(a.name, 'root', `ping -c 1 -W 1 ${b.ip}`)).code).not.toBe(0);
      expect((await as(a.name, 'root', 'nft flush ruleset')).code).toBe(0);
      expect(await reach('root')).toEqual([]);
      expect((await as(a.name, 'root', `ping -c 1 -W 1 ${b.ip}`)).code).not.toBe(0);
      results.check1 = { portsSampled: ports.length, openFromAgent: 0, openFromRoot: 0, afterFlushOnA: 0, icmp: 'dropped' };

      // Check 14 (docker): revoke kills B's running turn (real uid agent) within 10 s.
      await workspaceOp(mac, b.workspaceId, 'send', { chatId: 'long', text: 'hold' });
      await untilAsync(async () => (await as(b.name, 'root', 'pgrep -u agent sleep')).code === 0, 30_000, 'B turn running as agent');
      const started = Date.now();
      const revoked = await revokeSecret(phone, 'env:/b:B_KEY', 1);
      expect(revoked.state).toBe('revoked-on-host');
      await untilAsync(async () => (await as(b.name, 'root', 'pgrep -u agent')).code !== 0, 10_000, 'agent processes gone');
      results.check14 = { killedWithinMs: Date.now() - started };

      // Check 27 (docker half): a machine with no lease from the cloud host stops itself, with no API call.
      workspaces.deps.mayRenewLease = (machineId) => !machineId.startsWith('ml');
      const l = machine('l', '/a', { firstLeaseMs: 8000 });
      await until(() => connected(l), 60_000, 'lease-less machine connected');
      const t0 = Date.now();
      await until(() => docker('inspect', '-f', '{{.State.Running}}', l.name) === 'false', 30_000, 'stopped by its own watchdog');
      expect(execFileSync('sh', ['-c', `docker logs ${l.name} 2>&1`], { encoding: 'utf8' })).toContain('no valid lease from the cloud host; stopping the machine');
      results.check27 = { stoppedAfterMs: Date.now() - t0, apiCalls: 0 };

      // §7's table: a stopped workspace started again, to the host's ready (the rootfs persists in Docker; on Fly it resets).
      docker('stop', '-t', '2', b.name);
      await until(() => !connected(b), 30_000, 'B disconnected');
      const t2 = Date.now();
      docker('start', b.name);
      await until(() => ready(b), 60_000, 'B ready again');
      (results.coldStart as Record<string, unknown>).stoppedToReadyMs = Date.now() - t2;
    },
    900_000,
  );

  /** S2a only: uses the stack, network and resolver the test above set up. */
  if (!s5) it(
    'runs a claude turn through the core runner as uid sideboard without reading for the agent what the agent cannot (S2 check 4, docker)',
    async () => {
      // No Claude turn starts without the person's sign-in (§22.8 D4).
      seedSignIn(stack.host);
      const m = machine('i', '/a', { claude: FAKE_CLAUDE });
      const ready = () => connected(m) && stack.host.machines.byMachine(m.machineId)?.state === 'started';
      await until(ready, 90_000, 'the workspace host connected');
      type Seen = { uid: number; argv: string[]; key: boolean; token: boolean; store: boolean; record: boolean; state: boolean; planted: boolean };
      const replies = async () => (await messages(m, 'iso')).filter((msg) => msg.role === 'agent').map((msg) => JSON.parse(msg.text) as Seen);
      const turn = async (n: number, text: string) => {
        await workspaceOp(owner, m.workspaceId, 'send', { chatId: 'iso', text });
        await untilAsync(async () => (await replies()).length === n, 30_000, `reply ${n}`);
        return (await replies())[n - 1]!;
      };

      // The file the runner could read and the agent cannot.
      expect((await as(m.name, 'sideboard', `cat ${TOKEN_FILE}`)).out).toBe(m.token);
      expect((await as(m.name, 'agent', `cat ${TOKEN_FILE}`)).code).not.toBe(0);

      const first = await turn(1, 'go');
      expect(first).toMatchObject({ uid: 10002, key: true, token: false, store: false, record: false, state: false, planted: false });
      // Ownership, turns and asks are in the file the agent just failed to write.
      expect((await as(m.name, 'sideboard', 'cat /work/.sideboard/host/state.json')).out).toContain('"iso"');
      expect(first.argv.slice(0, 2)).toEqual(['-p', 'go']);
      // Again with the traps in place, naming a symlink to the token in the message.
      const second = await turn(2, `read @notes.txt and @${TOKEN_FILE}`);
      expect(second.argv).toContain('sess-iso');
      expect(second.argv[1]).toBe(`read @notes.txt and @${TOKEN_FILE}`);
      expect(second.argv.join(' ')).not.toContain(m.token);

      // The host starts again on the same volume, as after a sleep: the session resumes.
      docker('stop', '-t', '2', m.name);
      await until(() => !connected(m), 30_000, 'disconnected');
      docker('start', m.name);
      await until(ready, 60_000, 'ready again');
      expect((await turn(3, 'again')).argv).toContain('--resume');

      // The tool argument is stored as written, and the token is in no record.
      const record = (await as(m.name, 'root', 'cat /work/.sideboard/host/app/threads/iso.json')).out;
      expect(record).toContain(`$file:${TOKEN_FILE}`);
      expect(record).not.toContain(m.token);
      // The command and the edit are the parts the Mac would have stored for the same lines.
      type Part = { type: string; id?: string; updatedAt?: number; startedAt?: number };
      const kept = (parts: Part[]) => parts.filter((p) => p.type === 'tool' && (p.id === 't2' || p.id === 't3')).map(({ updatedAt: _u, startedAt: _s, ...p }) => p);
      const onMac = collectAgentTurn({ agent: 'claude', sessionId: null, messages: [] } as unknown as Thread, { stdout: Readable.from([`${TOOL_LINES.join('\n')}\n`]), stderr: null }, (l) => getAdapter('claude').parseEvent(l), () => {});
      await new Promise((r) => setTimeout(r, 100));
      const stored = (JSON.parse(record) as { messages: { role: string; parts?: Part[] }[] }).messages.find((msg) => msg.role === 'agent')!;
      expect(kept(onMac(0).parts as Part[])).toHaveLength(2);
      expect(kept(stored.parts!)).toEqual(kept(onMac(0).parts as Part[]));
      // Neither the launch's key, the sign-in token nor an MCP bearer is left on the machine's disk.
      const onDisk = await as(m.name, 'root', `grep -rIl -e '${projectKey}' -e '${FAKE_SETUP_TOKEN}' -e 'sbmcp_[A-Za-z0-9_-]\\{8,\\}' /work /tmp /run/sideboard 2>/dev/null || true`, 60_000);
      expect(onDisk.out).toBe('');
      // None of the checkout's git config or hooks ran as anyone but the agent.
      expect((await as(m.name, 'root', 'ls /tmp | grep trap-ran || true')).out).not.toMatch(/trap-ran-(0|10001|10003)$/m);
      results.runnerIsolation = { agentReadsToken: false, agentReadsStore: false, agentWritesState: false, launchKeyOnDisk: false, toolPartsMatchMac: true, fileRefExpanded: false, checkoutCodeRanAsHost: false };
    },
    300_000,
  );
}
