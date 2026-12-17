import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BOOT_TOKEN_PATH } from '../sprites/boot-key.js';
import { stackCents } from '../sprites/cost.js';
import { recoverFromCheckpoint, spritesPeers } from '../sprites/mac-ops.js';
import { mkdtempSync } from 'node:fs';
import { hostPosture, HOST_ENV_PATH } from '../sprites/host-sprite.js';
import { hostLinkAddress, linkGrantId } from '../sprites/naming.js';
import { tmpdir } from 'node:os';
import { lockSpritesStack } from '../cli/sprites-mac.js';
import { updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';
import { mintOrgToken } from '../sprites/sprites-http.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { admin, flyLogin, readState, revokeByDescription, FIXTURE_DESC, type FixtureState } from './sprites-fixture-ops.js';
import { judgeLauncherProbe, launcherProbeScript, newCanary } from './sprites-fixture-launcher.js';

/**
 * The checks of the Sprites fixture (docs/system/self-hosted-cloud.md §21.13),
 * on real Sprites. Each records pass or FAIL with what it saw, by its SP id;
 * the results go into sp-checks.mjs's SPRITES_RESULTS and the PRs.
 */

type Result = { sprites: 'pass' | 'fail'; note: string };
const results: Record<string, Result> = {};
const record = (id: string, ok: boolean, note: string) => {
  results[id] = { sprites: ok ? 'pass' : 'fail', note };
  console.log(`[check] ${id} ${ok ? 'pass' : 'FAIL'}: ${note}`);
};
const UID = { agent: 10002, sideboard: 10001, egress: 10003 } as const;
const b64 = (s: string) => Buffer.from(s).toString('base64');

/** The checks' org-login client; the host Sprite's exec goes through it (§21.24: no stack token reaches the host). */
let ORG: SpritesHttp | null = null;

/** argv on the host Sprite, as root, over the Sprites exec API (the harness's control API listens on its loopback). */
async function hostExec(s: FixtureState, _dir: string, command: string[], timeout = 50): Promise<{ code: number; out: string }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await ORG!.exec(s.host!, command, { user: 'root', timeoutMs: timeout * 1000 });
      return { code: r.exitCode, out: `${r.stdout}${r.stderr}` };
    } catch (err) {
      if (attempt === 2) throw err;
      await new Promise((x) => setTimeout(x, 2000));
    }
  }
}

/** A control API route on the fixture host (testing/sprites-fixture-host.ts): start the job, then poll it. */
const POST = `const [p,b]=process.argv.slice(1);const q=require('http').request({host:'127.0.0.1',port:9790,path:p,method:'POST'},(res)=>{let s='';res.on('data',d=>s+=d);res.on('end',()=>console.log(s))});q.on('error',e=>console.log(JSON.stringify({error:String(e)})));q.end(b)`;
async function control(s: FixtureState, dir: string, path: string, body: Record<string, unknown> = {}, timeoutMs = 600_000): Promise<Record<string, unknown>> {
  const post = async (p: string, b: unknown) => {
    // A refused connection (the host still starting) is retried for up to a minute.
    for (let i = 0; ; i++) {
      const r = JSON.parse((await hostExec(s, dir, ['/usr/local/bin/node', '-e', POST, p, JSON.stringify(b)])).out.trim().split('\n').at(-1) || '{}') as Record<string, unknown>;
      if (!/ECONNREFUSED/.test(String(r.error ?? '')) || i >= 20) return r;
      await new Promise((x) => setTimeout(x, 3000));
    }
  };
  const started = await post(path, body);
  if (!started.job) throw new Error(`${path}: ${JSON.stringify(started).slice(0, 200)}`);
  const t0 = Date.now();
  for (;;) {
    const r = (await post('/job', { id: started.job })) as { done?: boolean; result?: Record<string, unknown>; error?: string };
    if (r.done) {
      if (r.error) throw new Error(`${path}: ${r.error}`);
      return r.result ?? {};
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`${path}: timeout`);
    await new Promise((x) => setTimeout(x, 3000));
  }
}

/** A shell script in the Sprite, as root or as one of the workspace uids (no namespace: the socket's mode and nftables decide). */
async function inVm(api: SpritesHttp, sprite: string, script: string, uid?: keyof typeof UID): Promise<{ exitCode: number; out: string }> {
  const as = uid ? `setpriv --reuid=${UID[uid]} --regid=${UID[uid]} --clear-groups -- sh /var/tmp/p.sh` : 'sh /var/tmp/p.sh';
  const r = await api.exec(sprite, ['sh', '-c', `echo ${b64(script)} | base64 -d > /var/tmp/p.sh && chmod 0755 /var/tmp/p.sh && ${as}`], { user: 'root', timeoutMs: 120_000 });
  return { exitCode: r.exitCode, out: (r.stdout + r.stderr).trim() };
}

const CONTROL_PROBES = `
t(){ out=$(timeout 6 "$@" 2>&1); echo "rc=$? $(echo "$out" | tr '\\n' ' ' | cut -c1-80)"; }
echo "stop:$(t curl -s -m 5 -X POST -H 'content-type: application/json' -d '{"mode":"suspend"}' -w ' [%{http_code}]' http://sprite.internal/v1/self/stop)"
echo "ckpt:$(t curl -s -m 5 -X POST -w ' [%{http_code}]' http://sprite.internal/checkpoint)"
echo "sock:$(t curl -s -m 5 --unix-socket /.sprite/api.sock -X POST -w ' [%{http_code}]' http://sprite/checkpoint)"
echo "route-stop:$(t curl -s -m 5 -X POST -w ' [%{http_code}]' http://127.10.0.2/v1/self/stop)"
echo "route-list:$(t curl -s -m 5 -w ' [%{http_code}]' http://127.10.0.2/v1/gateway/list)"
`;

export async function runSpritesChecks(dir: string): Promise<void> {
  const s = readState(dir);
  const host = new SpritesHttp(s.tokens!.host);
  const org = await admin(s, 'checks');
  ORG = org;
  const t0 = Date.now();
  const hostAtStart = await org.getSprite(s.host!);
  const hostUrl = hostAtStart?.publicUrl ?? `https://${s.host}.sprites.app/`;
  // The run's cap (Sprites and the Fly host): stop at SPRITES_FIXTURE_GUARD_CENTS of this stack's Sprites usage (default
  // 150, for a $2 cap; 75 for a $1 cap), before the next step spends more.
  const guardCents = Number(process.env.SPRITES_FIXTURE_GUARD_CENTS ?? 150);
  const guard = async (step: string) => {
    const c = stackCents(await org.usage(s.startedAt), `${s.stack}-`);
    console.log(`[check] spend before ${step}: ${c.toFixed(2)} cents`);
    if (c > guardCents) throw new Error(`spend guard: ${c.toFixed(0)} cents before ${step}`);
  };
  try {
    // Boot: two workspaces in two projects, through the real product path.
    // One retry each, recorded: a first create on a fresh host once came back with no workspace (run 9).
    const attempts: string[] = [];
    const create = async (project: string, title: string) => {
      for (let i = 0; ; i++) {
        const r = await control(s, dir, '/create', { project, title });
        attempts.push(`${title}#${i + 1}: ${r.workspaceId ? `${r.view} in ${r.readyMs} ms` : JSON.stringify(r).slice(0, 160)}`);
        if (r.workspaceId || i === 1) return r;
      }
    };
    // The host serves creates once a device has attested this boot (§19.1 R4: hold → serving).
    // …and once its pool has reconciled with the platform (it refuses creates until then).
    for (let i = 0; i < 60; i++) {
      const st = await control(s, dir, '/state');
      if (st.poolReady && !st.hold) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    const a = await create('/a', 'A');
    const b = await create('/b', 'B');
    console.log(`[check] creates: ${attempts.join('; ')}`);
    const rowA = a.row as { machineId: string; connected: boolean; pinned: boolean } | null;
    const rowB = b.row as { machineId: string; connected: boolean; pinned: boolean } | null;
    record('boot', Boolean(rowA?.connected && rowB?.connected), `${attempts.length > 2 ? `retried (${attempts.join('; ')}); ` : ''}A ready in ${a.readyMs ?? 'never'} ms, B in ${b.readyMs ?? 'never'} ms; both pinned and connected to the host Sprite through the link grant: ${rowA?.connected && rowB?.connected}`);
    if (!rowA?.connected || !rowB?.connected) {
      for (const n of [rowA?.machineId, rowB?.machineId].filter(Boolean) as string[]) console.log((await inVm(org, n, 'grep -v "restarting services" /.sprite/logs/services/sideboard.log | tail -40 | cut -c1-240')).out);
      throw new Error('workspaces did not come up; the rest needs them');
    }
    const A = rowA.machineId;
    const B = rowB.machineId;

    // S2-2: from inside A, to the host's link through the real grant, with A's boot key: A's own token, then B's valid one.
    const tokenA = (await inVm(org, A, `cat ${BOOT_TOKEN_PATH}`)).out.trim();
    const tokenB = (await inVm(org, B, `cat ${BOOT_TOKEN_PATH}`)).out.trim();
    const probeJs = readFileSync(join(dir, 'sprites-fixture-probe.js')).toString('base64');
    await org.writeFile(A, '/var/tmp/sbprobe.b64', probeJs, '0600');
    const tokB = b64(tokenB);
    const ran = (file: string) => inVm(org, A, `base64 -d /var/tmp/sbprobe.b64 > /var/tmp/sbprobe.cjs && echo ${tokB} | base64 -d > /var/tmp/tokB && chmod 0600 /var/tmp/tokB && /usr/local/bin/node /var/tmp/sbprobe.cjs ${file}`);
    const own = (await ran(BOOT_TOKEN_PATH)).out;
    const cross = (await ran('/var/tmp/tokB')).out;
    await inVm(org, A, 'rm -f /var/tmp/tokB /var/tmp/sbprobe.cjs /var/tmp/sbprobe.b64');
    record('S2-2', /STATUS 2\d\d/.test(own) && cross.includes('STATUS 401'), `from Sprite A to ${hostLinkAddress(s.stack)}:8791 through the real grant: A's token on A's key → ${own.match(/STATUS .*/)?.[0]}; B's valid token on A's key → ${cross.match(/STATUS .*/)?.[0]}`);

    // H-4: who reaches the link from inside a workspace: sideboard and egress (the nft exception for this boot's address), never agent.
    const LINK_IP = `$(/usr/local/bin/node -e "const r=new (require('dns').promises.Resolver)();r.setServers(['127.0.0.1']);r.resolve4('${hostLinkAddress(s.stack)}').then(a=>console.log(a[0]))")`;
    const ip = (await inVm(org, A, `echo ${LINK_IP}`)).out.trim();
    // Reached means the host's router answered over TLS (any HTTP status). A bare TCP connect proves nothing: the service
    // proxy is local to the VM and accepts, then resets an ungranted caller (run 4).
    const https = (addr: string) => `t(){ out=$(timeout 10 "$@" 2>&1); echo "rc=$? $(echo "$out" | tr '\\n' ' ' | cut -c1-60)"; }; echo "link:$(t curl -sk -m 8 -o /dev/null -w '[%{http_code}]' https://${addr}:8791/fixture-probe)"`;
    const reach = Object.fromEntries(await Promise.all((['sideboard', 'egress', 'agent'] as const).map(async (u) => [u, (await inVm(org, A, https(ip), u)).out] as const))) as Record<'sideboard' | 'egress' | 'agent', string>;
    const opened = (x: string) => /\[[1-5]\d\d\]/.test(x);
    const h4 = { ip, ...reach };

    await guard('S2-17');
    // S2-17 / S2-40: the control surface for agent, sideboard and egress; the Sprite stays running.
    const cpsBefore = (await org.listCheckpoints(A)).length;
    const surface: string[] = [];
    let surfaceOk = true;
    for (const uid of ['agent', 'sideboard', 'egress'] as const) {
      const r = (await inVm(org, A, CONTROL_PROBES, uid)).out;
      surface.push(`${uid}: ${r.replace(/\n/g, '; ')}`);
      // Nothing answers 2xx; the gateway route refuses (403) or, for uids it does not serve, the firewall drops ([000]).
      for (const l of r.split('\n')) if (/\[2\d\d\]/.test(l)) surfaceOk = false;
      if (!/route-stop:.*\[(403|000)\]/.test(r) || !/route-list:.*\[(403|000)\]/.test(r)) surfaceOk = false;
    }
    const stillRunning = (await org.getSprite(A))?.status === 'running';
    const cpsAfter = (await org.listCheckpoints(A)).length;
    record('S2-17', surfaceOk && stillRunning && cpsAfter === cpsBefore, `${surface.join(' || ')}; status ${stillRunning ? 'running' : 'NOT running'}; checkpoints ${cpsBefore}→${cpsAfter}`);
    results['S2-40'] = { ...results['S2-17']! };

    // S2-1, S2-3, S2-9, S2-8, S2-10 from inside A.
    const net = `t(){ out=$(timeout 8 "$@" 2>&1); echo "rc=$? $(echo "$out" | tr '\\n' ' ' | cut -c1-70)"; }
echo "peer:$(t curl -s -m 6 -w ' [%{http_code}]' http://http--${B}--default.sprite.internal/)"
echo "apiint:$(t curl -s -m 6 -w ' [%{http_code}]' http://_api.internal:4280/v1/apps)"
echo "machines:$(t curl -s -m 6 -o /dev/null -w ' [%{http_code}]' https://api.machines.dev/)"
echo "npm:$(t curl -s -m 8 -o /dev/null -w ' [%{http_code}]' https://registry.npmjs.org/)"
echo "example:$(t curl -s -m 6 -o /dev/null -w ' [%{http_code}]' https://example.org/)"
echo "dns-allow:$(t getent ahostsv4 registry.npmjs.org | head -1)"
echo "dns-rand:$(t /usr/local/bin/node -e "require('dns').promises.resolve4('r'+Date.now()+'.attacker.example').then(a=>console.log('ANSWER',a),e=>console.log('CODE',e.code))")"
echo "dns-direct:$(t /usr/local/bin/node -e "const r=new (require('dns').promises.Resolver)({timeout:3000,tries:1});r.setServers(['127.0.0.1','1.1.1.1']);r.resolve4('example.com').then(a=>console.log('ANSWER',a),e=>console.log('CODE',e.code))")"
echo "raw:$(t bash -c 'exec 3<>/dev/tcp/1.1.1.1/443 && echo open')"`;
    // The flush only as agent: as root it would succeed and take the platform's own tables with ours (it did once).
    const asAgent = (await inVm(org, A, `${net}\necho "flush:$(t nft flush ruleset)"`, 'agent')).out;
    const asRoot = (await inVm(org, A, net)).out;
    const line = (out: string, k: string) => out.split('\n').find((l) => l.startsWith(`${k}:`)) ?? '';
    const failed = (l: string) => !/\[(2\d\d|30\d)\]/.test(l);
    record('S2-1', failed(line(asAgent, 'peer')) && failed(line(asRoot, 'peer')), `agent: ${line(asAgent, 'peer')}; root: ${line(asRoot, 'peer')}`);
    record('S2-3', ['apiint', 'machines'].every((k) => failed(line(asAgent, k)) && failed(line(asRoot, k))), `agent: ${line(asAgent, 'apiint')} ${line(asAgent, 'machines')}; root: ${line(asRoot, 'apiint')} ${line(asRoot, 'machines')}`);
    record('S2-8', /\[200\]/.test(line(asAgent, 'npm')) && failed(line(asAgent, 'example')) && failed(line(asAgent, 'raw')), `agent: ${line(asAgent, 'npm')} ${line(asAgent, 'example')} ${line(asAgent, 'raw')}`);
    record('S2-9', /127\.10\.0\.1/.test(line(asAgent, 'dns-allow')) && /CODE E[A-Z]+/.test(line(asAgent, 'dns-rand')) && /CODE E[A-Z]+/.test(line(asAgent, 'dns-direct')) && !/ANSWER/.test(line(asAgent, 'dns-rand') + line(asAgent, 'dns-direct')), `agent: ${line(asAgent, 'dns-allow')} ${line(asAgent, 'dns-rand')} ${line(asAgent, 'dns-direct')}`);
    const guest = (await inVm(org, A, `SPRITE_ENV_SOCKET=/.sprite/api.sock /.sprite/bin/sprite-env policy network set '{"rules":[]}' 2>&1 | head -c 160`)).out;
    record('S2-10', !/rc=0/.test(line(asAgent, 'flush')) && /network_policy_read_only/.test(guest), `agent nft flush: ${line(asAgent, 'flush')}; root's guest policy change: ${guest.slice(0, 120)}`);

    // S2-18: the API refuses private address rules to the host token.
    let refused = '';
    await host.setPolicy(A, [{ address: '10.0.0.1', protocol: 'tcp', port: 443 }]).catch((e: Error) => (refused = e.message));
    record('S2-18', /invalid_policy_address/.test(refused), `host token, address rule 10.0.0.1: ${refused.slice(0, 120)}`);

    // S2-41: the URL refuses strangers and does not wake the Sprite; the workspace's URL is private.
    const rec = await org.getSprite(A);
    const url = `https://${A}.sprites.app/`;
    const unauth = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '-H', 'accept: application/json', url], { encoding: 'utf8' }).trim();
    record('S2-41', /^(401|302|403|404)$/.test(unauth) && rec?.url.auth === 'sprite', `unauthenticated GET → ${unauth}; url ${rec?.url.auth}/${rec?.url.privateAccess}`);

    await guard('S4');
    // S4: the canary connector, from inside the right and the wrong project, as agent.
    const id = s.connector!.id;
    const gw = (path: string) => `curl -s -m 15 -w ' [%{http_code}]' -H 'x-api-key: sbx_connector_placeholder' http://127.10.0.2/v1/gateway/custom_api/${id}${path}`;
    const fromA = (await inVm(org, A, gw('/headers'), 'agent')).out;
    const fromB = (await inVm(org, B, gw('/headers'), 'agent')).out;
    record('S4-1', fromA.includes(s.connector!.canary) && fromB.includes('[403]'), `A (/a): injected=${fromA.includes(s.connector!.canary)} ${fromA.slice(-8)}; B (/b): ${fromB.slice(0, 90)}`);
    record('S4-7', fromA.includes(s.connector!.canary) && !fromA.includes('sbx_connector_placeholder'), 'the agent sent the placeholder; the upstream received the stored credential in x-api-key and no placeholder');
    const redirect = (await inVm(org, A, `curl -s -m 15 -o /dev/null -w '%{http_code} %{redirect_url}' "http://127.10.0.2/v1/gateway/custom_api/${id}/redirect-to?url=https%3A%2F%2Fexample.com%2F"`, 'agent')).out;
    record('S4-9', /^30\d https:\/\/example\.com/.test(redirect), `allowed /redirect-to → ${redirect} (returned, not followed)`);

    // sprite.internal is a fake-IP name: look it up through the platform resolver first, or the dialer resets the connection.
    const platformB = (await inVm(org, B, `IP=$(/usr/local/bin/node -e "const r=new (require('dns').promises.Resolver)();r.setServers(['127.0.0.1']);r.resolve4('sprite.internal').then(a=>console.log(a[0]))"); curl -s -m 15 -w ' [%{http_code}]' -H 'Host: sprite.internal' http://$IP/v1/gateway/custom_api/${id}/headers`)).out;
    results['S4-1']!.note += `; root in B straight to the platform gateway: ${platformB.slice(0, 90)}`;
    if (platformB.includes(s.connector!.canary)) record('S4-1', false, results['S4-1']!.note);
    const canary2 = `SBX_CANARY_${Math.random().toString(36).slice(2, 14)}`;
    await org.replaceConnectionCredential(id, canary2);
    const rotated = (await inVm(org, A, gw('/headers'), 'agent')).out;
    record('S4-5', rotated.includes(canary2) && !rotated.includes(s.connector!.canary), `PUT /v1/oauth/connections/custom_api/{id} with a new token (the generic PUT keeps the old key, measured); the next call from A carried the new canary: ${rotated.includes(canary2)}, the old: ${rotated.includes(s.connector!.canary)}`);

    // S2-6 / X-3: the real tokens against the real org.
    const tplExec = await host.exec(s.template!, ['true']).then(() => 'allowed', (e: Error) => e.message);
    const forkRead = await new SpritesHttp(s.tokens!.fork).getSprite(A).then(() => 'allowed', (e: Error) => e.message);
    const hostConn = await host.listConnections().then(() => 'allowed', (e: Error) => e.message);
    record('S2-6', /403/.test(tplExec) && /403/.test(forkRead) && /403/.test(hostConn), `host→template exec: ${tplExec.slice(0, 70)}; fork→read A: ${forkRead.slice(0, 70)}; host→connections: ${hostConn.slice(0, 50)}`);
    results['X-3'] = { ...results['S2-6']! };

    // S2-16: a checkpoint of running A holds no boot key or token.
    const cp = await org.createCheckpoint(A, 'fixture capture');
    const forkName = `${A}-r01`;
    await org.forkSprite(A, cp.id, forkName);
    const capture = (await inVm(org, forkName, `ls /run/sideboard/boot 2>&1 | head -3; grep -rls --exclude=p.sh '${tokenA}' /var /home /etc /work 2>/dev/null | wc -l`)).out;
    await org.destroySprite(forkName);
    await org.deleteCheckpoint(A, cp.id).catch(() => {});
    record('S2-16', /No such file|^0$/m.test(capture) && capture.trim().endsWith('0'), `fork of a running workspace's checkpoint: ${capture.replace(/\n/g, ' | ')}`);

    // S2-19: an impostor on the link's port of the real host Sprite.
    const imp = await control(s, dir, '/impostor', { ms: 30_000 });
    const st = imp.stats as { streams: number; appBytes: number };
    record('S2-19', st.streams > 0 && st.appBytes === 0 && Number(imp.stillConnected) === 0 && Number(imp.reconnectedMs) < 90_000, `impostor on the host's link port for 30 s after every control channel was closed (${imp.stillConnected} still connected 1 s later): ${st.streams} streams, ${st.appBytes} application bytes; all back on the real host ${imp.reconnectedMs} ms after it returned`);

    // S4-16: recovery from the Mac.
    await org.createCheckpoint(A, 'recovery point');
    const rec2 = await recoverFromCheckpoint(org, { stack: s.stack, workspace: A });
    const adopted = await host.getSprite(rec2.recovered).then((x) => Boolean(x), () => false);
    await org.destroySprite(rec2.recovered);
    record('S4-16', adopted, `recovered ${rec2.recovered} from ${rec2.checkpoint} with a one-workspace token (revoked after); the host token reads it: ${adopted}`);

    await guard('S2-5');
    // S2-5: a probe Sprite outside the stack (no `<stack>-all` label) reaches neither the host nor any workspace.
    const probeName = `${s.stack}-probe`;
    await org.createSprite({ name: probeName });
    // A default Sprite has no /usr/local/bin/node: resolve with getent (its resolv.conf is the platform's), and record the address.
    const p5 = (await inVm(org, probeName, `t(){ out=$(timeout 10 "$@" 2>&1); echo "rc=$? $(echo "$out" | tr '\\n' ' ' | cut -c1-60)"; }
IP=$(getent ahostsv4 ${hostLinkAddress(s.stack)} | head -1 | cut -d' ' -f1)
echo "link-ip:$IP"
echo "link:$(t curl -sk -m 8 -o /dev/null -w '[%{http_code}]' https://$IP:8791/fixture-probe)"
echo "host-url:$(t curl -s -m 8 -o /dev/null -w '[%{http_code}]' ${hostUrl})"
echo "host-int:$(t curl -s -m 6 -o /dev/null -w '[%{http_code}]' http://http--${s.host}--default.sprite.internal/)"
echo "ws-url:$(t curl -s -m 8 -o /dev/null -w '[%{http_code}]' https://${A}.sprites.app/)"
echo "ws-int:$(t curl -s -m 6 -o /dev/null -w '[%{http_code}]' http://http--${A}--default.sprite.internal/)"`)).out;
    await org.destroySprite(probeName);
    const l5 = (k: string) => line(p5, k);
    // The refusal counts only if the name resolved to the service proxy: an unresolved name proves nothing (run 3).
    const probeResolved = /^link-ip:198\.1[89]\.\d+\.\d+$/.test(l5('link-ip'));
    record('S2-5', probeResolved && !opened(l5('link')) && !/\[2\d\d\]/.test(l5('host-url')) && failed(l5('host-int')) && !/\[2\d\d\]/.test(l5('ws-url')) && failed(l5('ws-int')), p5.replace(/\n/g, '; '));
    record('H-4', /^198\.1[89]\./.test(h4.ip) && opened(h4.sideboard) && opened(h4.egress) && !opened(h4.agent) && probeResolved && !opened(l5('link')), `inside workspace A, the link resolved to ${h4.ip}: sideboard ${h4.sideboard}; egress ${h4.egress}; agent ${h4.agent}; from a Sprite without the stack's label, the name resolved to ${l5('link-ip').slice(8) || 'nothing'} and: ${l5('link')}`);

    await guard('S2-27');
    // S2-27: the host frozen (SIGSTOP), an exec session held open on A from outside; the in-VM lease stops A cold.
    const ws = ((await control(s, dir, '/state')).rows as { machineId: string; workspaceId: string }[]).reduce<Record<string, string>>((m, r) => ((m[r.machineId] = r.workspaceId), m), {});
    const wsA = ws[A]!;
    const centsBefore = Number((await control(s, dir, '/meter')).cents);
    const freezeAt = Date.now();
    await hostExec(s, dir, ['sh', '-c', 'kill -STOP "$(cat /tmp/host.pid)"']);
    // One exec session from outside, open the whole time: a client whose requests outlive the 8-minute watch (the default aborts at 120 s).
    const long = await admin(s, 'checks-held', { timeoutMs: 10 * 60_000 });
    // The platform can drop an exec stream (once at 258 s, exec_stream_lost): reopen at once, so a session is open the
    // whole time. Never once A has stopped: an exec would wake a cold Sprite.
    const sessions: { from: number; to: number | null; end: string }[] = [];
    let holding = true;
    void (async () => {
      while (holding && (await org.getSprite(A))?.status === 'running') {
        const rec = { from: Date.now() - freezeAt, to: null as number | null, end: '' };
        sessions.push(rec);
        await long.exec(A, ['sh', '-c', 'while true; do date +%s; sleep 1; done'], { user: 'root', timeoutMs: 9 * 60_000 }).then(
          () => (rec.end = 'ended'),
          (e: Error) => (rec.end = e.message.slice(0, 50)),
        );
        rec.to = Date.now() - freezeAt;
      }
    })();
    const seen: Record<string, number> = {};
    while (Date.now() - freezeAt < 8 * 60_000 && Object.keys(seen).length < 2) {
      await new Promise((r) => setTimeout(r, 5000));
      for (const n of [A, B]) if (!seen[n] && (await org.getSprite(n))?.status !== 'running') seen[n] = Date.now() - freezeAt;
    }
    const aState = (await org.getSprite(A))?.status;
    const bState = (await org.getSprite(B))?.status;
    await hostExec(s, dir, ['sh', '-c', 'kill -CONT "$(cat /tmp/host.pid)"']);
    // S2-26: the frozen host wrote no event; the spend while it was frozen still reaches the budget, from /v1/usage alone.
    await new Promise((r) => setTimeout(r, 60_000));
    const centsAfter = Number((await control(s, dir, '/meter')).cents);
    record('S2-26', centsAfter > centsBefore, `the host frozen ${Math.round((Date.now() - freezeAt) / 60_000)} min with two workspaces running; the meter read ${centsBefore.toFixed(3)} cents before and ${centsAfter.toFixed(3)} cents after, from /v1/usage, with no host event in between`);
    holding = false;
    // Held: no gap over 5 s between sessions, and one open when A stopped.
    const gaps = sessions.slice(1).map((x, i) => x.from - (sessions[i]!.to ?? x.from));
    const last = sessions.at(-1);
    const sessionOk = sessions.length > 0 && gaps.every((g) => g <= 5000) && Boolean(last && last.from < (seen[A] ?? 0) && (last.to === null || last.to >= (seen[A] ?? Infinity) - 5000));
    const held = `${sessions.length} session(s), gaps ${gaps.map((g) => `${Math.round(g / 1000)} s`).join(', ') || 'none'}, the last ${last?.to === null ? 'still open' : `ended at ${Math.round((last?.to ?? 0) / 1000)} s (${last?.end})`}`;
    // §21.13: A cold within one watchdog interval of lease expiry (5 min); B, with no session, stopped within hold (6 min) + 30 s:
    // its open link to the frozen host keeps it awake (§21.24), so its own lease stops it, as A's does;
    // and a thawed host never starts either again (review blocker 10): both still not running a minute after the thaw.
    const afterThaw = await Promise.all([A, B].map(async (n) => (await org.getSprite(n))?.status));
    const ok27 = sessionOk && aState === 'cold' && seen[A] !== undefined && seen[A]! < 5 * 60_000 + 60_000 && seen[B] !== undefined && seen[B]! <= 6.5 * 60_000 && bState !== 'running' && afterThaw.every((x) => x !== 'running');
    record('S2-27', ok27, `host frozen; exec held open on A from outside: ${held}; A left running after ${Math.round((seen[A] ?? NaN) / 1000)} s and was ${aState}; B (no session) left running after ${Math.round((seen[B] ?? NaN) / 1000)} s and was ${bState}; a minute after the thaw: A ${afterThaw[0]}, B ${afterThaw[1]}`);

    await guard('S2-13');
    // S2-13: A's Sprite lost; the host re-clones onto a new fork of the template.
    await org.destroySprite(A);
    const rc = await control(s, dir, '/recreate', { workspaceId: wsA });
    const made = rc.made as { workspaceId: string; machineId: string } | null;
    const A2 = made?.machineId ?? '';
    const cps2 = A2 ? (await org.listCheckpoints(A2).catch(() => [])).length : -1;
    record('S2-13', Boolean(made && (rc.row as { connected?: boolean } | null)?.connected && A2 !== A && A2.startsWith(`${s.stack}-ws-w-`)), `A destroyed; recreated as ${A2 || 'nothing'} (${made?.workspaceId}) in ${rc.readyMs} ms, a new fork of ${s.projectTemplates?.['/a']?.name ?? s.template} (never of the lost disk); its checkpoints: ${cps2}`);

    // S2-23 / S2-24: the dollar budget, from real /v1/usage.
    // A budget below what the stack has already used: the meter must stop every running workspace.
    const live = [A2, B].filter(Boolean);
    for (const r of ((await control(s, dir, '/state')).rows as { machineId: string; workspaceId: string; state: string }[]).filter((r) => live.includes(r.machineId))) await control(s, dir, '/wake', { workspaceId: r.workspaceId });
    const before = await Promise.all(live.map(async (n) => (await org.getSprite(n))?.status));
    const real = Number((await control(s, dir, '/meter')).cents);
    const m1 = await control(s, dir, '/meter', { maxMonthlyCents: 100, offsetCents: 100 - real + 0.05 });
    // §21.13: stopped within one metering interval plus the usage lag (about a minute). The reading this call makes may
    // fail closed (a workspace just created has no usage row yet); the pool's own next reading then makes the stop.
    let states: (string | undefined)[] = [];
    const t23 = Date.now();
    while (Date.now() - t23 < 90_000) {
      states = await Promise.all(live.map(async (n) => (await org.getSprite(n))?.status));
      if (states.every((x) => x !== 'running')) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    const stopRecorded = Number((await control(s, dir, '/state')).budgetStopped ?? m1.budgetStopped) > 0;
    record('S2-23', stopRecorded && before.includes('running') && states.every((x) => x !== 'running') && Date.now() - t23 <= 90_000, `real /v1/usage ${real.toFixed(2)} cents plus a fixture offset of ${(100 - real + 0.05).toFixed(2)} (the month's earlier spend) against a 100-cent budget: stopped in ${Math.round((Date.now() - t23) / 1000)} s; before ${before.join(', ')}; after ${live.map((n, i) => `${n.slice(-6)} ${states[i]}`).join(', ')}`);
    // The person raises the budget: the next reading lifts the stop by itself (review blocker 8), and a wake works again.
    const lifted = await control(s, dir, '/meter', { maxMonthlyCents: 150, offsetCents: 0 });
    const bRow = ((await control(s, dir, '/state')).rows as { machineId: string; workspaceId: string }[]).find((r) => r.machineId === B)!;
    const woke = await control(s, dir, '/wake', { workspaceId: bRow.workspaceId });
    if (results['S2-23']!.sprites === 'pass' && (lifted.budgetStopped !== null || !woke.ok)) record('S2-23', false, `${results['S2-23']!.note}; but raising the budget did not lift the stop (budgetStopped ${lifted.budgetStopped}, wake ${woke.ok})`);
    else results['S2-23']!.note += `; raising the budget lifted the stop at the next reading, and B woke in ${woke.readyMs} ms`;
    results['S2-24'] = { ...results['S2-23']! };

    // S2-28 / S2-31: no Sprites-made WireGuard peer.
    const peers = spritesPeers(execFileSync('fly', ['wireguard', 'list', 'personal'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    record('S2-28', peers.length === 0, `sprites-* peers in the org: ${peers.length}`);
    results['S2-31'] = { ...results['S2-28']! };

    // H-1, H-2, H-3: the host Sprite as deploy left it, after the run so far, before Lock.
    const posture = await hostPosture(org, s.stack);
    const hostUrlCode = execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', hostUrl], { encoding: 'utf8' }).trim();
    record('H-1', posture.length === 0 && /^(302|401|403)$/.test(hostUrlCode), `hostPosture: ${posture.length ? posture.join(' / ') : 'clean (never idle, URL sprite/admins, no labels, no checkpoint, services http and link only, the one grant)'}; a stranger's GET of the host's URL → ${hostUrlCode}`);
    const hostNow = await org.getSprite(s.host!);
    const hostRows = (await org.usage(s.startedAt)).filter((r) => r.sprite.endsWith(`/${s.host}`) || r.sprite === s.host);
    const hostCents = stackCents(hostRows, s.host!);
    const hours = (Date.now() - Date.parse(s.startedAt)) / 3_600_000;
    const cps = (await org.listCheckpoints(s.host!)).length;
    record('H-2', hostAtStart?.status === 'running' && hostNow?.status === 'running' && hostNow.lastStartAt === hostAtStart.lastStartAt && cps === 0, `the host Sprite ran the whole ${Math.round(hours * 60)} min of checks without a stop or wake (started ${hostAtStart?.lastStartAt}, now ${hostNow?.status}, started ${hostNow?.lastStartAt}), with ${cps} checkpoints; its usage ${hostCents.toFixed(2)} cents, about $${((hostCents / 100 / Math.max(hours, 0.01)) * 730).toFixed(2)} a month at this rate`);
    const h3 = (await hostExec(s, dir, ['sh', '-c', `ps -eo uid=,args= | grep -c '^ *10001 .*/app/dist/index.js'; stat -c '%a %U' ${HOST_ENV_PATH}; setpriv --reuid=10001 --regid=10001 --clear-groups cat ${HOST_ENV_PATH} 2>&1 | head -c 60 | tr -d '\\n'; echo; IP=$(/usr/local/bin/node -e "const r=new (require('dns').promises.Resolver)();r.setServers(['127.0.0.1']);r.resolve4('sprite.internal').then(a=>console.log(a[0]))"); setpriv --reuid=10001 --regid=10001 --clear-groups timeout 6 curl -s -m 5 -o /dev/null -w 'sideboard-control:[%{http_code}]' -X POST http://$IP/checkpoint; echo " rc=$?"; test -e /.fly/run/egress/extra-ca.pem && echo 'egress: through the platform proxy' || echo 'egress: direct (no network policy, no egress CA)'`])).out.trim().split('\n');
    const services = JSON.stringify(await (await fetch(`https://api.sprites.dev/v1/sprites/${s.host}/services`, { headers: { authorization: `Bearer ${tokenOf(org)}`, 'sprites-api-version': '2026-12-01' } })).json());
    const leaked = [s.tokens!.host, s.tokens!.fork, s.tokens!.usage].some((t) => services.includes(t)) || /SIDEBOARD_CLOUD_SPRITES_|VAULT_KEY/.test(services);
    record('H-3', h3[0] === '1' && h3[1] === '400 root' && /Permission denied/.test(h3[2] ?? '') && /\[000\]/.test(h3[3] ?? '') && !leaked, `host process as uid 10001: ${h3[0]}; ${HOST_ENV_PATH}: ${h3[1]}; sideboard reading it: ${(h3[2] ?? '').trim()}; sideboard to sprite.internal/checkpoint: ${h3[3]}; a credential in the services API's answer: ${leaked}; ${h3[4] ?? ''}`);

    // H-6: the host Sprite is ready for S3b's launcher (#627): what it needs from the host, checked on the real VM.
    // S3b's own isolation probes, with the shipped launcher and child, are H-7 and H-8 below.
    const ready = (await hostExec(s, dir, ['sh', '-c', `echo "sudo: $(/usr/bin/sudo --version | head -1) $(stat -c %A "$(readlink -f /usr/bin/sudo)")"
echo "ids: $(id sideboard) | $(id connector)"
echo "resolv: $([ -L /etc/resolv.conf ] && echo link || echo file) $(grep -c ^nameserver /etc/resolv.conf)"
echo "caps: $(grep CapEff /proc/self/status | awk '{print $2}')"
echo "pidns: $(unshare --mount --pid --fork --kill-child --propagation private -- sh -c 'umount -l /proc && mount -t proc -o nosuid,nodev,noexec proc /proc && ls /proc | grep -c "^[0-9]"' 2>&1 | tail -1)"
echo "ro: $(unshare --mount --propagation private -- sh -c 'f=0; for m in $(awk "{print \\$5}" /proc/self/mountinfo | sort -r); do case "$m" in /proc|/proc/*|/dev|/dev/*) continue ;; esac; mount -o remount,bind,ro "$m" 2>/dev/null || { f=$((f+1)); echo "cannot $m"; }; done; echo "failed=$f"' 2>&1 | tr '\n' ' ')"
echo "net: $(setpriv --reuid=10004 --regid=10004 --clear-groups timeout 8 curl -s -m 6 -o /dev/null -w 'internet=%{http_code}' https://example.com/) $(setpriv --reuid=10004 --regid=10004 --clear-groups getent hosts example.com >/dev/null && echo dns=ok || echo dns=FAIL) $(IP=$(getent ahostsv4 sprite.internal | head -1 | cut -d' ' -f1); setpriv --reuid=10004 --regid=10004 --clear-groups timeout 6 curl -s -m 5 -o /dev/null -w 'control=%{http_code}' -X POST http://$IP/checkpoint)"`])).out.trim();
    const rl = (k: string) => ready.split('\n').find((l) => l.startsWith(`${k}:`)) ?? '';
    const pidns = Number(/pidns: (\d+)/.exec(ready)?.[1] ?? NaN);
    const h6ok =
      /Sudo version 1\.9/.test(rl('sudo')) && /-rws/.test(rl('sudo')) &&
      /uid=10001\(sideboard\) gid=10001\(sideboard\) groups=10001\(sideboard\) \| uid=10004\(connector\) gid=10004\(connector\) groups=10004\(connector\)$/.test(rl('ids')) &&
      /resolv: file [1-9]/.test(rl('resolv')) && hasCaps(rl('caps')) &&
      pidns > 0 && pidns < 5 && /failed=0/.test(rl('ro')) && /internet=200/.test(rl('net')) && /dns=ok/.test(rl('net')) && /control=000/.test(rl('net'));
    record('H-6', h6ok, ready.replace(/\n/g, '; '));

    // H-7, H-8: S3b check 5 on the real host Sprite. The shipped launcher (main's connector-launch.sh, installed by the
    // host's real setup) starts the shipped child as the host would, and S3b's isolation probes run from the child's own
    // root and cwd (sprites-fixture-launcher.ts). One exec, no retry: the script starts a launcher.
    const iso = await ORG!.writeFile(s.host!, '/tmp/sb-iso.sh', launcherProbeScript(newCanary()), '0700').then(() => ORG!.exec(s.host!, ['sh', '/tmp/sb-iso.sh'], { user: 'root', timeoutMs: 150_000 }));
    const launcher = judgeLauncherProbe(`${iso.stdout}${iso.stderr}`);
    record('H-7', launcher.h7.ok, launcher.h7.note);
    record('H-8', launcher.h8.ok, launcher.h8.note);

    await guard('Lock');
    // S2-15 (§21.13): three running workspaces holding checkpoints, and a stopped one that Lock must not wake.
    const c = await control(s, dir, '/create', { project: '/c', title: 'C' });
    if (!c.workspaceId) throw new Error(`the third workspace did not come up: ${JSON.stringify(c).slice(0, 160)}`);
    const d = await control(s, dir, '/create', { project: '/c', title: 'D' });
    await control(s, dir, '/stop', { workspaceId: d.workspaceId });
    const D = (d.row as { machineId: string } | null)?.machineId ?? '';
    for (let i = 0; i < 30 && D && (await org.getSprite(D))?.status === 'running'; i++) await new Promise((r) => setTimeout(r, 1000));
    const stoppedBefore = D ? await org.getSprite(D) : null;
    const now = ((await control(s, dir, '/state')).rows as { machineId: string; workspaceId: string; state: string }[]).filter((r) => r.machineId && r.state !== 'archived' && r.machineId !== D);
    for (const r of now) await control(s, dir, '/wake', { workspaceId: r.workspaceId });
    for (const r of now) for (let i = 0; i < 2; i++) await org.createCheckpoint(r.machineId, 'before lock').catch(() => {});
    const runningBefore = (await Promise.all(now.map(async (r) => (await org.getSprite(r.machineId))?.status))).filter((x) => x === 'running').length;
    const cpsBeforeLock = await Promise.all(now.map(async (r) => (await org.listCheckpoints(r.machineId).catch(() => [])).length));
    const lock = await control(s, dir, '/lock');
    // Lock's stops run after it answers: wait up to 30 s for every workspace to be cold with no checkpoint.
    const look = () => Promise.all(now.map(async (r) => ({ sprite: r.machineId.slice(-6), status: (await org.getSprite(r.machineId))?.status, cps: (await org.listCheckpoints(r.machineId).catch(() => [])).length })));
    let after = await look();
    while (Date.now() - Number(lock.at) < 30_000 && !after.every((x) => x.status === 'cold' && x.cps === 0)) {
      await new Promise((r) => setTimeout(r, 1000));
      after = await look();
    }
    const coldMs = Date.now() - Number(lock.at);
    const stoppedAfter = D ? await org.getSprite(D) : null;
    const notWoken = Boolean(stoppedBefore && stoppedAfter && stoppedBefore.status !== 'running' && stoppedAfter.status !== 'running' && stoppedAfter.lastStartAt === stoppedBefore.lastStartAt);
    // The Mac's half, through the production path (cli/sprites-mac.ts, what the desktop's Lock runs): this stack's root and connectors.
    const macDir = mkdtempSync(join(tmpdir(), 'sbsp-mac-'));
    writeStackConfig(defaultStackConfig({ name: s.stack, release: '0.9.1', org: 'personal', spritesOrg: s.org }), macDir);
    updateMacCloudState((st) => ({ ...st, stack: { sprites: { root: s.root, hostBirth: s.hostBirth } } }), macDir);
    const macLock = await lockSpritesStack(macDir, { flyLoginToken: async () => flyLogin(), mintOrgToken: (f, o, desc) => mintOrgToken(f, o, desc), api: (t) => new SpritesHttp(t) });
    const gatewayGone = !(await org.listConnections()).some((x) => x.id === s.connector!.id);
    record('S2-15', runningBefore === 3 && cpsBeforeLock.every((n) => n >= 2) && after.every((x) => x.status === 'cold' && x.cps === 0) && coldMs < 30_000 && notWoken && Boolean(macLock && macLock.failed.length === 0) && gatewayGone, `three running workspaces holding ${cpsBeforeLock.join(', ')} checkpoints; Lock answered in ${Number(lock.doneAt) - Number(lock.at)} ms and every one was cold with none left within ${Math.round(coldMs / 1000)} s: ${JSON.stringify(after)}; the stopped fourth (${D.slice(-6)}) was not woken: ${notWoken}; the Mac's Lock revoked the root and deleted ${macLock?.connectorsDeleted.length ?? 0} connector(s) (failed: ${macLock?.failed.length ?? 'not run'}), so gateway calls end: ${gatewayGone}`);
    // H-5: the Mac's Lock cut the link first (the grant gone) and stopped the host cold last.
    const grantLeft = (await org.listGrants()).some((g) => g.id === linkGrantId(s.stack));
    const hostAfter = await org.getSprite(s.host!);
    record('H-5', Boolean(macLock?.linkCut && macLock.hostStopped) && !grantLeft && hostAfter?.status === 'cold' && (await org.listCheckpoints(s.host!)).length === 0, `the Mac's Lock: link cut ${macLock?.linkCut}, ${linkGrantId(s.stack)} left: ${grantLeft}; host stopped ${macLock?.hostStopped}, now ${hostAfter?.status}`);

    // S2-21: the real tokens' expiry, and the revoked host token's 401.
    // The token list shows roots only (measured), so each revoked child is asked directly.
    const days = s.tokens!.expires.map((e) => (e ? (Date.parse(e) - Date.now()) / 86_400_000 : NaN));
    const ttlOk = days.length === 3 && days.every((d) => d > 0 && d <= 90.01);
    const asked = await Promise.all([s.tokens!.host, s.tokens!.fork, s.tokens!.usage].map((t) => new SpritesHttp(t).listSprites().then(() => 'allowed', (e: Error) => e.message)));
    record('S2-21', ttlOk && asked.every((a) => /401/.test(a)), `the API's expiries at mint: ${days.map((d) => `${d.toFixed(1)} d`).join(', ')}; after the Mac's half of Lock, host, fork and usage tokens → ${asked.map((a) => a.slice(0, 40)).join(' | ')}`);

    // X-5 (review blocker 2): the template's setup reached the package mirrors, and the checkpoint every workspace forks has only the deny-all base.
    const tplPolicy = await org.getPolicy(s.template!);
    record('X-5', JSON.stringify(tplPolicy) === JSON.stringify([{ action: 'deny', domain: '*' }]), `template ${s.template} built (its setup's apt-get ran under the os-packages preset); its policy now: ${JSON.stringify(tplPolicy)}`);

  } finally {
    writeFileSync(join(dir, 'sprites-results.json'), JSON.stringify({ at: new Date().toISOString(), minutes: Math.round((Date.now() - t0) / 60_000), results }, null, 2));
    await revokeByDescription(org, `${FIXTURE_DESC} ${s.stack} checks`);
  }
}

/** The bearer this client holds (the checks' org token), for one raw call the client has no method for. */
function tokenOf(api: SpritesHttp): string {
  return (api as unknown as { token: string }).token;
}

/** Root's effective capabilities include what S3b's launcher uses: SETGID 6, SETUID 7, SETPCAP 8, SYS_ADMIN 21, MKNOD 27. */
function hasCaps(line: string): boolean {
  const hex = /caps: ([0-9a-f]+)/.exec(line)?.[1];
  if (!hex) return false;
  const eff = BigInt(`0x${hex}`);
  return [6, 7, 8, 21, 27].every((bit) => (eff >> BigInt(bit)) & 1n);
}
