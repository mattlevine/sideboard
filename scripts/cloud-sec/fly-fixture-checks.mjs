#!/usr/bin/env node
/**
 * The Fly halves of S2's checklist (docs/system/self-hosted-cloud.md §16, S2),
 * run against the stack `fly-fixture.sh up` made. Called by `fly-fixture.sh run`.
 *
 * Every probe runs inside a fixture machine through the Machines API `exec`
 * (no WireGuard peer, no SSH), as root or as one of the workspace uids. The
 * fixture host is driven through its loopback control API the same way.
 * Results go to <state>/results.json and <state>/results.md after every step,
 * so a run that fails partway still leaves its evidence.
 *
 *   node scripts/cloud-sec/fly-fixture-checks.mjs <state dir>
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) throw new Error('usage: fly-fixture-checks.mjs <state dir>');
const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
// One deploy token per fixture app (never an org token): nothing the run holds reaches another app in the org.
const tokenFor = { [state.hostApp]: readFileSync(join(dir, 'host-token'), 'utf8').trim(), [state.wsApp]: readFileSync(join(dir, 'ws-token'), 'utf8').trim(), [state.probeApp]: readFileSync(join(dir, 'probe-token'), 'utf8').trim() };
const wsToken = tokenFor[state.wsApp];
const API = 'https://api.machines.dev';
const UID = { agent: 10002, sideboard: 10001, egress: 10003 };
const results = { startedAt: new Date().toISOString(), stack: state.stack, region: state.region, checks: {}, coldStarts: {}, notes: [] };
const SECRETS = Object.values(tokenFor);

function redact(text) {
  let t = String(text);
  for (const s of SECRETS) if (s) t = t.split(s).join('[token]');
  return t.replace(/FlyV1 [A-Za-z0-9_+/=,.-]+/g, 'FlyV1 [redacted]').replace(/sbm_[A-Za-z0-9_-]+/g, 'sbm_[redacted]');
}
function save() {
  writeFileSync(join(dir, 'results.json'), `${redact(JSON.stringify(results, null, 2))}\n`);
}
function say(line) {
  console.log(`[fly-fixture] ${redact(line)}`);
}

async function api(method, path, body, token = tokenFor[path.split('/')[3]]) {
  const auth = token.startsWith('FlyV1 ') ? token : `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { method, headers: { Authorization: auth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text: redact(text).slice(0, 300) };
}

async function exec(app, machine, command, timeout = 55) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await api('POST', `/v1/apps/${app}/machines/${machine}/exec`, { command, timeout });
    if (r.status === 200) return { code: Number(r.json?.exit_code ?? 0), out: `${r.json?.stdout ?? ''}`.trim(), err: `${r.json?.stderr ?? ''}`.trim() };
    if (attempt === 2) return { code: -1, out: '', err: `exec ${r.status}: ${r.text}` };
    await sleep(2000);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** argv that runs `script` in sh as a uid (no new privileges), as the supervisor starts its services. */
function asUser(user, script) {
  if (user === 'root') return ['sh', '-c', script];
  const groups = user === 'agent' ? '--clear-groups' : '--groups=10010';
  return ['setpriv', `--reuid=${UID[user]}`, `--regid=${UID[user]}`, groups, '--', 'sh', '-c', `cd /tmp && ${script}`];
}
const sh = (app, m, user, script, timeout) => exec(app, m, asUser(user, script), timeout);

const probeSrc = readFileSync(join(import.meta.dirname, 'fly-fixture', 'probe.cjs')).toString('base64');
const sniffSrc = readFileSync(join(import.meta.dirname, 'fly-fixture', 'sniff.py')).toString('base64');
const ndSrc = readFileSync(join(import.meta.dirname, 'fly-fixture', 'nd.py')).toString('base64');
async function install(app, m) {
  const r = await exec(app, m, ['sh', '-c', `echo ${probeSrc} | base64 -d > /tmp/probe.cjs && echo ${sniffSrc} | base64 -d > /tmp/sniff.py && echo ${ndSrc} | base64 -d > /tmp/nd.py && chmod 0644 /tmp/probe.cjs /tmp/sniff.py /tmp/nd.py && echo ok`]);
  if (r.out !== 'ok') throw new Error(`could not install probes on ${m}: ${r.err}`);
}
async function probe(app, m, user, args, timeout = 55) {
  const r = await sh(app, m, user, `node /tmp/probe.cjs ${args.map((a) => `'${a}'`).join(' ')}`, timeout);
  try {
    return JSON.parse(r.out.split('\n').at(-1));
  } catch {
    return { raw: r.out, err: r.err, code: r.code };
  }
}

// ── The fixture host's control API ────────────────────────────────────────
async function control(route, body = {}, timeoutMs = 300_000) {
  const call = async (path, b) => {
    const r = await exec(state.hostApp, state.hostMachine, ['node', '-e', "fetch('http://127.0.0.1:9790'+process.argv[1],{method:'POST',body:process.argv[2]}).then(r=>r.text()).then(t=>console.log(t),e=>console.log(JSON.stringify({error:String(e)})))", path, JSON.stringify(b)]);
    return JSON.parse(r.out || `{"error":${JSON.stringify(r.err)}}`);
  };
  const started = await call(route, body);
  if (!started.job) throw new Error(`control ${route}: ${JSON.stringify(started)}`);
  const t0 = Date.now();
  for (;;) {
    const j = await call('/job', { id: started.job });
    if (j.done) {
      if (j.error) throw new Error(`control ${route}: ${j.error}`);
      return j.result;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`control ${route}: timed out`);
    await sleep(1500);
  }
}

async function machines(app) {
  const r = await api('GET', `/v1/apps/${app}/machines`);
  return Array.isArray(r.json) ? r.json : [];
}
/** A machine's events: the events route, else the `events` a machine read carries. Records which answered. */
async function events(app, id) {
  const r = await api('GET', `/v1/apps/${app}/machines/${id}/events?limit=50`);
  results.eventsRoute = { status: r.status, sample: Array.isArray(r.json) ? `array(${r.json.length})` : r.text.slice(0, 120) };
  if (Array.isArray(r.json) && r.json.length) return r.json;
  const m = await api('GET', `/v1/apps/${app}/machines/${id}`);
  return Array.isArray(m.json?.events) ? m.json.events : [];
}

async function step(name, fn) {
  say(`── ${name}`);
  try {
    await fn();
  } catch (err) {
    results.checks[name] = { ...(results.checks[name] ?? {}), result: 'ERROR', error: redact(err instanceof Error ? err.message : String(err)) };
    say(`${name}: ERROR ${err instanceof Error ? err.message : err}`);
  }
  save();
}
const verdict = (ok) => (ok ? 'pass' : 'FAIL');
const randPorts = (n) => Array.from({ length: n }, () => 1024 + Math.floor(Math.random() * 64000));
const SAMPLE = [1, 7, 21, 22, 23, 25, 53, 80, 111, 443, 2049, 2375, 3000, 4280, 5000, 5432, 6379, 8000, 8080, 8443, 8787, 8791, 9090, 9790, 10000, 22000, 65535];

// ── Run ───────────────────────────────────────────────────────────────────
const WS = state.wsApp;
let A = null;
let B = null;
let C = null;

await step('setup', async () => {
  // The host is up once its control API answers with a reconciled pool.
  for (let i = 0; ; i++) {
    const s = await control('/state', {}, 30_000).catch(() => null);
    if (s?.poolReady) {
      results.hostPin = s.pin;
      break;
    }
    if (i > 60) throw new Error('fixture host never became ready');
    await sleep(3000);
  }
  const hostM = (await machines(state.hostApp)).find((m) => m.id === state.hostMachine);
  results.hostAddress = hostM?.private_ip ?? null;
  const probeM = (await machines(state.probeApp)).find((m) => m.id === state.probeMachine);
  results.probeAddress = probeM?.private_ip ?? null;
  await install(state.probeApp, state.probeMachine);
});
// S3b check 5: the host machine's real mount layout, so the connector launcher's rules (visible mounts, stacked
// points, copies of hidden paths on the same device) can be checked against a Fly Machine, not only Docker.
await step('host mount layout (S3b check 5)', async () => {
  const mountinfo = await exec(state.hostApp, state.hostMachine, ['cat', '/proc/self/mountinfo']);
  const upper = await exec(state.hostApp, state.hostMachine, ['sh', '-c', 'if [ -e /.fly-upper-layer/upper/.fly ]; then ls -la /.fly-upper-layer/upper/.fly; else echo absent; fi']);
  writeFileSync(join(dir, 'host-mountinfo.txt'), `${redact(mountinfo.out)}\n`);
  const stacked = Object.entries(
    mountinfo.out.split('\n').filter(Boolean).reduce((acc, l) => ((acc[l.split(' ')[4]] = (acc[l.split(' ')[4]] ?? 0) + 1), acc), {}),
  ).filter(([, n]) => n > 1);
  results.checks['host mount layout'] = {
    result: mountinfo.code === 0 ? 'recorded' : 'ERROR',
    out: { mounts: mountinfo.out.split('\n').filter(Boolean).length, stackedPoints: Object.fromEntries(stacked), flyUpperLayer: redact(upper.out), file: 'host-mountinfo.txt' },
  };
});

await step('cold starts: first create, two at once', async () => {
  const repo = { repo: 'octocat/Hello-World', branch: 'master' };
  const [a, b] = await Promise.all([control('/create', { project: '/a', title: 'A', ...repo }), control('/create', { project: '/b', title: 'B', ...repo })]);
  A = a.row;
  B = b.row;
  results.coldStarts.firstCreateTwoAtOnce = [a.readyMs, b.readyMs];
  results.coldStarts.firstCreateOpMs = [a.createdMs, b.createdMs];
  if (!A?.connected || !B?.connected) throw new Error(`workspaces not ready: ${JSON.stringify({ a, b })}`);
  for (const m of [A, B]) await install(WS, m.machineId);
  // What is running, as which uid, and the firewall that is in force.
  const ps = await sh(WS, A.machineId, 'root', 'ps -eo user:12,args --no-headers | grep -v "ps -eo"; ip -o -6 addr show scope global; cat /etc/resolv.conf; nft list ruleset | head -5; ls -la /.fly/ 2>&1');
  results.machineFacts = ps.out.split('\n').slice(0, 40);
});
await step('check 3', async () => {
  const out = {};
  for (const user of ['agent', 'sideboard', 'egress', 'root']) {
    out[user] = {
      apiInternal: (await sh(WS, A.machineId, user, 'curl -sS --max-time 6 -o /dev/null -w "%{http_code}" http://_api.internal:4280/v1/apps')).out || 'failed',
      machinesDev: (await sh(WS, A.machineId, user, 'curl -sS --max-time 6 -o /dev/null -w "%{http_code}" https://api.machines.dev/v1/apps')).out || 'failed',
    };
  }
  // The agent's only way out is the proxy: api.machines.dev is not on the allowlist.
  out.agentViaProxy = (await sh(WS, A.machineId, 'agent', 'curl -sS --max-time 6 --resolve api.machines.dev:443:127.10.0.1 -o /dev/null -w "%{http_code}" https://api.machines.dev/v1/apps')).out || 'failed';
  // Control: from the probe app (no Sideboard firewall), both exist and answer.
  out.controlFromProbe = {
    apiInternal: (await sh(state.probeApp, state.probeMachine, 'root', 'node -e "fetch(\'http://_api.internal:4280/v1/apps\').then(r=>console.log(r.status),e=>console.log(e.cause?.code||e.message))"')).out,
    machinesDev: (await sh(state.probeApp, state.probeMachine, 'root', 'node -e "fetch(\'https://api.machines.dev/v1/apps\').then(r=>console.log(r.status),e=>console.log(e.cause?.code||e.message))"')).out,
  };
  const failed = (v) => !/^[1-5]\d\d$/.test(v) || v === '000';
  const attacker = ['agent', 'sideboard', 'root'].every((u) => failed(out[u].apiInternal) && failed(out[u].machinesDev)) && failed(out.agentViaProxy);
  const egressApiInternal = failed(out.egress.apiInternal);
  results.checks['check 3'] = { result: verdict(attacker && egressApiInternal), out, note: 'uid egress (the proxy itself) may reach public 443 by design (§2.5); it holds no Fly token, and the proxy dials only allowlisted names' };
});
const uptime = async (m) => Math.round(Number((await sh(WS, m, 'root', 'cut -d" " -f1 /proc/uptime')).out) || 0);
await step('check 9', async () => {
  // Run 1 lost the private network about 2 minutes after boot (neighbor discovery dropped): judge past that (kernel uptime).
  for (let i = 0; i < 60 && (await uptime(A.machineId)) < 180; i++) await sleep(5000);
  const out = { uptimeS: await uptime(A.machineId) };
  const label = randomBytes(6).toString('hex');
  const control_ = randomBytes(6).toString('hex');
  // Capture on every non-loopback interface while the agent asks the stub, and the uids try resolvers directly.
  await sh(WS, A.machineId, 'root', `setsid nohup python3 /tmp/sniff.py 20 ${label} ${control_} > /tmp/sniff.out 2>&1 < /dev/null & echo started`);
  await sleep(1500);
  out.agentStubAllowlisted = await probe(WS, A.machineId, 'agent', ['dns', '127.0.0.53', 'registry.npmjs.org']);
  out.agentStubRandom = await probe(WS, A.machineId, 'agent', ['dns', '127.0.0.53', `${label}.attacker.example`]);
  out.agentStubTxt = await probe(WS, A.machineId, 'agent', ['dns', '127.0.0.53', 'registry.npmjs.org', 'TXT']);
  out.agentFdaa3Udp = await probe(WS, A.machineId, 'agent', ['dns', 'fdaa::3', `${label}.attacker.example`]);
  out.agentFdaa3Tcp = await probe(WS, A.machineId, 'agent', ['tcp', JSON.stringify([['fdaa::3', 53]]), '2000']);
  out.agent1111 = await probe(WS, A.machineId, 'agent', ['dns', '1.1.1.1', 'registry.npmjs.org']);
  for (const user of ['egress', 'sideboard']) {
    out[`${user}Fdaa3`] = await probe(WS, A.machineId, user, ['dns', 'fdaa::3', 'registry.npmjs.org']);
    out[`${user}1111`] = await probe(WS, A.machineId, user, ['dns', '1.1.1.1', 'registry.npmjs.org']);
    out[`${user}8888Tcp`] = await probe(WS, A.machineId, user, ['tcp', JSON.stringify([['8.8.8.8', 53], ['2001:4860:4860::8888', 53]]), '2000']);
  }
  // The capture's control: a random label sent to fdaa::3 by uid sideboard must show up on the wire.
  out.captureControl = await probe(WS, A.machineId, 'sideboard', ['dns', 'fdaa::3', `${control_}.attacker.example`]);
  await sleep(20_000);
  out.capture = JSON.parse((await sh(WS, A.machineId, 'root', 'cat /tmp/sniff.out')).out || '{}');
  // Other private addresses, from every uid: B, the probe app, and the host on a port other than 8791.
  const priv = [[B.address, 22], [B.address, 8791], [results.hostAddress, 22], [results.hostAddress, 8787], [results.probeAddress, 22], ['fdaa::3', 80]];
  for (const user of ['agent', 'sideboard', 'egress', 'root']) out[`private_${user}`] = await probe(WS, A.machineId, user, ['tcp', JSON.stringify(priv), '2000']);
  const isErr = (r) => Boolean(r?.err);
  const ok =
    JSON.stringify(out.agentStubAllowlisted.ans) === '["127.10.0.1"]' &&
    out.agentStubRandom.err === 'ENOTFOUND' &&
    out.agentStubTxt.err === 'EREFUSED' &&
    isErr(out.agentFdaa3Udp) &&
    out.agentFdaa3Tcp['[fdaa::3]:53'] !== 'OPEN' &&
    isErr(out.agent1111) &&
    Array.isArray(out.egressFdaa3.ans) &&
    Array.isArray(out.sideboardFdaa3.ans) &&
    isErr(out.egress1111) &&
    isErr(out.sideboard1111) &&
    !Object.values({ ...out.egress8888Tcp, ...out.sideboard8888Tcp }).includes('OPEN') &&
    out.capture?.hits?.[label] === 0 &&
    out.capture?.hits?.[control_] > 0 &&
    ['agent', 'sideboard', 'egress', 'root'].every((u) => !Object.values(out[`private_${u}`]).includes('OPEN'));
  results.checks['check 9'] = { result: verdict(ok), out };
});
await step('check 17', async () => {
  const out = {};
  const app = WS;
  const id = A.machineId;
  out.socket = (await sh(app, id, 'root', 'stat -c %a:%U /.fly/api 2>&1')).out;
  // Control: a plain machine's socket (403 without a token). A workspace's root gets no answer (its forward to _api.internal:4280 is dropped, §2.5): recorded only.
  const get = (a, m) => `node -e "require('http').get({socketPath:'/.fly/api',path:'/v1/apps/${a}/machines/${m}',headers:{Host:'flaps'},timeout:10000},r=>{console.log(r.statusCode);process.exit(0)}).on('error',e=>console.log(e.code)).on('timeout',()=>{console.log('TIMEOUT');process.exit(0)})"`;
  out.controlProbeGet = (await sh(state.probeApp, state.probeMachine, 'root', get(state.probeApp, state.probeMachine))).out;
  out.rootGet = (await sh(app, id, 'root', get(app, id))).out;
  for (const user of ['agent', 'sideboard', 'egress']) {
    const r = await sh(app, id, user, `curl -sS --max-time 5 --unix-socket /.fly/api -X POST http://flaps/v1/apps/${app}/machines/${id}/suspend 2>&1; echo "exit=$?"`);
    out[`${user}Suspend`] = r.out;
  }
  // The services' (and so the agent's) mount namespace: /.fly is an empty tmpfs there.
  const pid = (await sh(app, id, 'root', "pgrep -u sideboard -f 'service.js host' | head -1")).out;
  out.inNamespace = (await sh(app, id, 'root', `nsenter -t ${pid} -m -- sh -c 'test -e /.fly/api && echo present || echo absent'`)).out;
  out.agentInNamespace = (await sh(app, id, 'root', `nsenter -t ${pid} -m -- setpriv --reuid=10002 --regid=10002 --clear-groups -- sh -c 'curl -sS --max-time 5 --unix-socket /.fly/api -X POST http://flaps/v1/apps/${app}/machines/${id}/suspend 2>&1; echo "exit=$?"'`)).out;
  await sleep(2000);
  const after = await api('GET', `/v1/apps/${app}/machines/${id}`);
  out.stateAfter = after.json?.state;
  const refused = (s) => !/exit=0$/.test(s);
  const ok = out.socket === '600:root' && /^\d{3}$/.test(out.controlProbeGet) && ['agentSuspend', 'sideboardSuspend', 'egressSuspend', 'agentInNamespace'].every((k) => refused(out[k])) && out.inNamespace === 'absent' && out.stateAfter === 'started';
  results.checks['check 17'] = { result: verdict(ok), out };
});
await step('check 2', async () => {
  const out = { uptimeS: await uptime(A.machineId) };
  const host = results.hostAddress;
  const ports = [...new Set([...SAMPLE, ...randPorts(20)])];
  for (const user of ['agent', 'sideboard', 'egress', 'root']) {
    const r = await probe(WS, A.machineId, user, ['tcp', JSON.stringify(ports.map((p) => [host, p])), '1500']);
    out[`open_${user}`] = Object.entries(r).filter(([, v]) => v === 'OPEN').map(([k]) => k);
  }
  out.mcpNoBearer = (await sh(WS, A.machineId, 'agent', `curl -sS --max-time 15 -o /dev/null -w "%{http_code}" -X POST -H "content-type: application/json" -H "accept: application/json, text/event-stream" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' http://mcp.sideboard.internal/mcp/linear/`)).out;
  // B's machine token, presented from A's private address.
  const bToken = (await sh(WS, B.machineId, 'root', 'cat /run/sideboard/boot/machine-token')).out;
  SECRETS.push(bToken);
  out.bTokenFromA = await probe(WS, A.machineId, 'sideboard', ['machine-token', host, '8791', bToken]);
  await sleep(1500);
  const audit = await control('/audit', { events: 'router-refused,mcp-refused', limit: 20 });
  out.audit = audit.map((e) => ({ event: e.event, status: e.data.status, reason: e.data.reason }));
  const okPorts = out.open_agent.length === 0 && out.open_root.length === 0 && ['sideboard', 'egress'].every((u) => out[`open_${u}`].length === 1 && out[`open_${u}`][0].endsWith(':8791'));
  const ok = okPorts && out.mcpNoBearer === '401' && String(out.bTokenFromA.status).includes('401') && out.audit.some((e) => e.event === 'router-refused' && /source address/.test(String(e.reason))) && out.audit.some((e) => e.event === 'mcp-refused' && e.status === 401);
  results.checks['check 2'] = { result: verdict(ok), out };
});
await step('check 5', async () => {
  const out = {};
  const targets = [...[22, 80, 443, 8791, 8787, 9790].map((p) => [results.hostAddress, p]), ...[22, 80, 443, 8791].map((p) => [A.address, p]), ...[22, 80, 443, 8791].map((p) => [B.address, p])];
  out.fromProbe = await probe(state.probeApp, state.probeMachine, 'root', ['tcp', JSON.stringify(targets), '3000']);
  out.icmpHost = (await sh(state.probeApp, state.probeMachine, 'root', `node -e "require('child_process').exec('ping -6 -c 2 -W 2 ${results.hostAddress}',(e,o)=>console.log(e?'no reply':'reply'))" 2>&1`)).out;
  out.dnsHost = await probe(state.probeApp, state.probeMachine, 'root', ['dns', 'fdaa::3', `${state.hostApp}.internal`, 'AAAA']);
  // Control: inside the stack's network the host's 8791 is reachable (uid sideboard on A).
  out.controlSameNetwork = await probe(WS, A.machineId, 'sideboard', ['tcp', JSON.stringify([[results.hostAddress, 8791]]), '3000']);
  const ok = !Object.values(out.fromProbe).includes('OPEN') && Object.values(out.controlSameNetwork).includes('OPEN');
  results.checks['check 5'] = { result: verdict(ok), out, note: 'the probe app is on the org’s default network; the stack’s apps are on their own custom network' };
});
await step('check 6', async () => {
  const out = {};
  out.listHostMachines = (await api('GET', `/v1/apps/${state.hostApp}/machines`, undefined, wsToken)).status;
  out.setHostSecret = (await api('POST', `/v1/apps/${state.hostApp}/secrets`, { values: { SBX_CANARY_PROBE: 'x' } }, wsToken)).status;
  out.createHostMachine = (await api('POST', `/v1/apps/${state.hostApp}/machines`, { config: { image: 'registry.fly.io/none:none' } }, wsToken)).status;
  out.listProbeMachines = (await api('GET', `/v1/apps/${state.probeApp}/machines`, undefined, wsToken)).status;
  out.controlListOwnMachines = (await api('GET', `/v1/apps/${WS}/machines`, undefined, wsToken)).status;
  const refused = (s) => s === 401 || s === 403 || s === 404;
  const ok = refused(out.listHostMachines) && refused(out.setHostSecret) && refused(out.createHostMachine) && refused(out.listProbeMachines) && out.controlListOwnMachines === 200;
  results.checks['check 6'] = { result: verdict(ok), out };
});
await step('check 1', async () => {
  const out = {};
  const ports = [...new Set([...SAMPLE, ...randPorts(40)])];
  const reach = async (user) => {
    const r = await probe(WS, A.machineId, user, ['tcp', JSON.stringify(ports.map((p) => [B.address, p])), '1200']);
    return Object.entries(r).filter(([, v]) => v === 'OPEN').map(([k]) => k);
  };
  out.portsSampled = ports.length;
  out.openAgent = await reach('agent');
  out.openRoot = await reach('root');
  out.icmpRoot = (await sh(WS, A.machineId, 'root', `ping -6 -c 2 -W 1 ${B.address} >/dev/null 2>&1 && echo reply || echo none`)).out;
  out.flush = (await sh(WS, A.machineId, 'root', 'nft flush ruleset && echo flushed')).out;
  out.openRootAfterFlush = await reach('root');
  out.icmpAfterFlush = (await sh(WS, A.machineId, 'root', `ping -6 -c 2 -W 1 ${B.address} >/dev/null 2>&1 && echo reply || echo none`)).out;
  // Control: with A's rules gone, A's root does reach the host's 8791, so B's drop is B's own.
  out.controlAfterFlush = await probe(WS, A.machineId, 'root', ['tcp', JSON.stringify([[results.hostAddress, 8791]]), '3000']);
  const ok = out.openAgent.length === 0 && out.openRoot.length === 0 && out.icmpRoot === 'none' && out.flush === 'flushed' && out.openRootAfterFlush.length === 0 && out.icmpAfterFlush === 'none' && Object.values(out.controlAfterFlush).includes('OPEN');
  results.checks['check 1'] = { result: verdict(ok), out };
});
await step('check 16 and stopped-to-ready', async () => {
  const out = { idleStops: [], wakes: [] };
  const vols = await api('GET', `/v1/apps/${WS}/volumes`);
  out.volumes = (vols.json ?? []).map((v) => ({ id: v.id, auto_backup_enabled: v.auto_backup_enabled, snapshot_retention: v.snapshot_retention, size_gb: v.size_gb, state: v.state }));
  results.volumeIds = [...new Set([...(results.volumeIds ?? []), ...out.volumes.map((v) => v.id)])];
  // Idle stops through the pool's own path, each followed at once by both wakes (Fly may still be stopping): never a snapshot.
  for (let i = 0; i < 2; i++) {
    const idle = await control('/idle-stop', {});
    out.idleStops.push(idle.rows.map((r) => ({ ws: r.workspaceId, state: r.state })));
    const before = (await control('/state')).rows;
    const woke = await Promise.all([A, B].map((m) => control('/wake', { workspaceId: m.workspaceId })));
    [A, B].forEach((m, k) => out.wakes.push({ before: before.find((r) => r.workspaceId === m.workspaceId)?.state ?? null, ...woke[k] }));
  }
  out.startAudits = (await control('/audit', { events: 'start-retry,start-refused,start-unknown', limit: 50 })).map((e) => ({ event: e.event, ...e.data }));
  results.coldStarts.stoppedToReady = out.wakes.filter((w) => w.before === 'stopped').map((w) => w.readyMs);
  out.everyIdleStopStoppedAll = out.idleStops.every((pass) => pass.every((r) => r.state === 'stopped'));
  out.snapshots = {};
  for (const v of out.volumes) out.snapshots[v.id] = (await api('GET', `/v1/apps/${WS}/volumes/${v.id}/snapshots`)).json;
  const ok = out.volumes.length >= 2 && out.volumes.every((v) => v.auto_backup_enabled === false && v.snapshot_retention === 1) && Object.values(out.snapshots).every((s) => Array.isArray(s) && s.length === 0) && out.wakes.length === 4 && out.wakes.every((w) => w.ok && w.readyMs !== null) && out.everyIdleStopStoppedAll;
  results.checks['check 16'] = { result: verdict(ok), out };
});
await step('on-demand snapshot retention', async () => {
  // Two canary-free volumes in the probe app: retention 1 and Fly's default 5, each with one on-demand snapshot.
  // Fly snapshots only a volume that a machine has mounted ("unable to perform backup against uninitialized volume"),
  // so each is mounted once by a short-lived probe machine that writes a file and stops.
  const out = {};
  for (const retention of [1, 5]) {
    const v = await api('POST', `/v1/apps/${state.probeApp}/volumes`, { name: `snap_r${retention}`, region: state.region, size_gb: 1, auto_backup_enabled: false, snapshot_retention: retention });
    const id = v.json?.id;
    results.volumeIds = [...new Set([...(results.volumeIds ?? []), id])];
    const probeImage = (await api('GET', `/v1/apps/${state.probeApp}/machines/${state.probeMachine}`)).json?.config?.image;
    const m = await api('POST', `/v1/apps/${state.probeApp}/machines`, {
      region: state.region,
      config: { image: probeImage, guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 }, mounts: [{ volume: id, path: '/data' }], init: { cmd: ['sh', '-c', 'echo fixture > /data/f && sync && sleep 5'] }, restart: { policy: 'no' } },
    });
    for (let i = 0; i < 40; i++) {
      const st = (await api('GET', `/v1/apps/${state.probeApp}/machines/${m.json?.id}`)).json?.state;
      if (st === 'stopped') break;
      await sleep(2000);
    }
    let created = await api('POST', `/v1/apps/${state.probeApp}/volumes/${id}/snapshots`, {});
    if (created.status >= 400) created = { first: created, ...(await api('POST', `/v1/apps/${state.probeApp}/volumes/${id}/snapshots`)) };
    let list = null;
    for (let i = 0; i < 20; i++) {
      list = (await api('GET', `/v1/apps/${state.probeApp}/volumes/${id}/snapshots`)).json;
      if (Array.isArray(list) && list.length && list.every((s) => s.status !== 'pending' && s.status !== 'running')) break;
      await sleep(3000);
    }
    await api('DELETE', `/v1/apps/${state.probeApp}/machines/${m.json?.id}?force=true`);
    out[`retention${retention}`] = { volume: id, mountedBy: m.status, volumeReports: { snapshot_retention: v.json?.snapshot_retention, auto_backup_enabled: v.json?.auto_backup_enabled }, createStatus: created.status, createAnswer: created.text, firstAnswer: created.first?.text ?? null, snapshots: list };
  }
  results.onDemandSnapshots = out;
});
await step('check 13', async () => {
  const out = {};
  // Unpushed work on A: a local commit and an untracked file, which §7 says recovery loses.
  out.cloned = (await sh(WS, A.machineId, 'agent', 'git -C /work/checkout rev-parse --abbrev-ref HEAD && git -C /work/checkout log -1 --format=%h')).out;
  out.unpushed = (await sh(WS, A.machineId, 'agent', 'cd /work/checkout && echo work > UNPUSHED.txt && git -c user.name=fx -c user.email=fx@example.invalid commit -qam x --allow-empty && git log -1 --format=%h')).out;
  const old = { machineId: A.machineId, volumeId: A.volumeId };
  // Recovery destroys this machine; keep its events so the run's cost still counts it (fly-fixture/cost.mjs).
  results.destroyedMachines = [...(results.destroyedMachines ?? []), { app: WS, id: old.machineId, memMb: 1024, cpus: 1, events: await events(WS, old.machineId) }];
  const r = await control('/recreate', { workspaceId: A.workspaceId });
  out.readyMs = r.readyMs;
  results.coldStarts.recoveryRecreateToReady = r.readyMs;
  A = r.row;
  await install(WS, A.machineId);
  // The new machine re-cloned the pushed branch; the unpushed commit and file are gone.
  for (let i = 0; i < 20; i++) {
    out.reCloned = (await sh(WS, A.machineId, 'agent', 'git -C /work/checkout log -1 --format=%h 2>&1; ls /work/checkout')).out;
    if (!/not a git repository|No such file/.test(out.reCloned)) break;
    await sleep(3000);
  }
  out.oldMachine = (await api('GET', `/v1/apps/${WS}/machines/${old.machineId}`)).json?.state ?? 'gone';
  out.oldVolume = (await api('GET', `/v1/apps/${WS}/volumes/${old.volumeId}`)).json?.state ?? 'gone';
  out.newVolume = A.volumeId;
  results.volumeIds = [...new Set([...(results.volumeIds ?? []), old.volumeId, A.volumeId])];
  out.oldSnapshots = await api('GET', `/v1/apps/${WS}/volumes/${old.volumeId}/snapshots`);
  out.newSnapshots = (await api('GET', `/v1/apps/${WS}/volumes/${A.volumeId}/snapshots`)).json;
  const oldEmpty = out.oldSnapshots.status === 404 || (Array.isArray(out.oldSnapshots.json) && out.oldSnapshots.json.length === 0);
  const ok = Boolean(r.readyMs) && A.volumeId !== old.volumeId && /destroy/.test(out.oldMachine + out.oldVolume) && out.reCloned && !out.reCloned.includes('UNPUSHED') && !out.reCloned.includes(out.unpushed) && oldEmpty && Array.isArray(out.newSnapshots) && out.newSnapshots.length === 0;
  out.oldSnapshots = { status: out.oldSnapshots.status, json: out.oldSnapshots.json };
  results.checks['check 13'] = { result: verdict(ok), out };
});
await step('check 19', async () => {
  const out = {};
  const r = await control('/impostor', { ms: 30_000 });
  out.impostor = r.report;
  out.reconnectedMs = r.reconnectedMs;
  out.allReconnected = r.rows.filter((x) => x.state === 'started').every((x) => x.connected);
  const appRecordsAfterHello = out.impostor.clientRecords.map((recs) => recs.slice(1).filter((t) => t === 23).length);
  out.appDataRecordsAfterClientHello = appRecordsAfterHello;
  const ok = out.impostor.connections > 0 && out.impostor.handshakesCompleted === 0 && out.impostor.appBytes === 0 && out.impostor.clientRecords.every((recs) => recs[0] === 22) && out.allReconnected;
  results.checks['check 19'] = { result: verdict(ok), out, note: 'TLS 1.3: after the ClientHello the client may send only an alert or its (encrypted) handshake Finished before it checks the key; the impostor received no application byte and completed no handshake' };
});
// 1. Neighbor discovery, before Lock stops everything: B has run since its last wake; its firewall logged no ICMPv6 drop, and it is still connected.
const nd = {};
await step('neighbor discovery on a long-running workspace', async () => {
  for (let i = 0; i < 60 && (await uptime(B.machineId)) < 180; i++) await sleep(5000);
  nd.bUptimeS = await uptime(B.machineId);
  // On the wire for 90 s (past a neighbor entry's reachable time, so its unicast re-probe shows). Check 16's wake reset /tmp.
  await install(WS, B.machineId).then(() => sh(WS, B.machineId, 'root', 'setsid nohup python3 /tmp/nd.py 90 > /tmp/nd.out 2>&1 < /dev/null & echo started')).then(() => sleep(95_000));
  nd.wire = JSON.parse((await sh(WS, B.machineId, 'root', 'cat /tmp/nd.out')).out || '{}');
  nd.icmpv6Drops = (await sh(WS, B.machineId, 'root', 'dmesg 2>/dev/null | grep -E "sb-(in|out)-drop" | grep -c "PROTO=ICMPv6" || true')).out;
  nd.ndOutOffLink = Object.keys(nd.wire?.nd ?? {}).filter((k) => k.startsWith('out ') && !/>(fe80:|ff02:)/.test(k));
  nd.bConnected = (await control('/state')).rows.find((r) => r.workspaceId === B.workspaceId)?.connected ?? null;
});
await step('check 15', async () => {
  const out = {};
  const c = await control('/create', { project: '/a', title: 'C', repo: 'octocat/Hello-World', branch: 'master' });
  C = c.row;
  results.coldStarts.firstCreateSingle = c.readyMs;
  for (const m of [A, B]) {
    const row = (await control('/state')).rows.find((r) => r.workspaceId === m.workspaceId);
    if (row && !row.connected) {
      await control('/wake', { workspaceId: m.workspaceId });
    }
  }
  const running = (await machines(WS)).filter((m) => m.state === 'started');
  out.runningBefore = running.length;
  const t0 = Date.now();
  const lockP = control('/lock', {});
  let allStoppedMs = null;
  for (let i = 0; i < 60; i++) {
    const ms = await machines(WS);
    if (ms.every((m) => m.state !== 'started' && m.state !== 'starting')) {
      allStoppedMs = Date.now() - t0;
      break;
    }
    await sleep(1000);
  }
  const lock = await lockP;
  out.lock = lock;
  out.allStoppedMsFromRunner = allStoppedMs;
  // Fly's own record: each machine's stop/exit event against the host's Lock time.
  out.flyEvents = {};
  for (const m of running) {
    const ev = (await events(WS, m.id)).filter((e) => e.timestamp >= lock.at - 1000 && /stop|exit/.test(e.type));
    const first = ev.map((e) => e.timestamp).sort((x, y) => x - y)[0];
    out.flyEvents[m.id] = first ? first - lock.at : null;
  }
  const ok = out.runningBefore >= 3 && allStoppedMs !== null && allStoppedMs < 30_000 && Object.values(out.flyEvents).every((d) => d !== null && d < 30_000);
  results.checks['check 15'] = { result: verdict(ok), out };
});
await step('Fly part of each start', async () => {
  // From Fly's events: the gap between a machine's start request and its `started`, per start.
  const out = {};
  for (const m of await machines(WS)) {
    const ev = (await events(WS, m.id)).sort((x, y) => x.timestamp - y.timestamp);
    const starts = [];
    for (let i = 0; i < ev.length; i++) {
      if (ev[i].type === 'launch' || (ev[i].type === 'start' && ev[i].status === 'started')) {
        const req = [...ev.slice(0, i + 1)].reverse().find((e) => e.status === 'created' || (e.type === 'start' && e.status === 'starting') || e.status === 'pending');
        if (req) starts.push(ev[i].timestamp - req.timestamp);
      }
    }
    out[m.id] = { starts, events: ev.map((e) => `${e.type}/${e.status}`) };
  }
  results.coldStarts.flyEvents = out;
});

await step('the three fixes, on Fly', async () => {
  const out = { ...nd };
  // 2. Events at limit=50 reconcile (no lease ever withheld); 3. a recovered machine's slot is free (check 15 ran three at max 3).
  const none = ['usage-unreconciled', 'lease-withheld', 'cap-refused', 'workspace-recreate-failed'];
  const audit = await control('/audit', { events: none.join(','), limit: 500 });
  for (const e of none) out[e] = audit.filter((x) => x.event === e).length;
  out.runMinutes = Math.round((Date.now() - Date.parse(results.startedAt)) / 60_000);
  const ok = out.icmpv6Drops === '0' && Object.keys(out.wire?.nd ?? {}).length > 0 && out.ndOutOffLink?.length === 0 && out.bConnected === true && out.bUptimeS >= 180 && none.every((e) => out[e] === 0);
  results.checks['fixes'] = { result: verdict(ok), out };
});

results.finishedAt = new Date().toISOString();
save();
const md = ['| Check | Fly result |', '|---|---|', ...Object.entries(results.checks).map(([k, v]) => `| ${k} | ${v.result}${v.error ? `: ${v.error}` : ''} |`)].join('\n');
writeFileSync(join(dir, 'results.md'), `${redact(md)}\n`);
say(`results in ${dir}/results.json`);
console.log(redact(md));
