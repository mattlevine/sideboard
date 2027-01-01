import { chmodSync, writeFileSync } from 'node:fs';
import { createServer as createHttp, request as httpRequest, type Server } from 'node:http';
import { createServer as createHttps } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_SETUP_TOKEN, startFakeModelServer, type FakeModelServer } from '../mirror/testing/fake-model-server.js';
import { cliRunner, locateInstalls, makeMachine, replyText, turnFor, type Installs } from '../mirror/testing/resume-rig.js';
import { RESUME_CLAUDE_VERSIONS } from '../mirror/resume-versions.js';
import { constrainedTls } from './workspace/github-ca.js';
import { modelGate, signInHashes } from './workspace/model-gate.js';

/**
 * The sealed run's model gate against the pinned `claude` itself
 * (docs/system/cloud-automations-prompts.md, "The sealed machine"). The gate
 * refuses whatever it does not know, so what the CLI really sends is the test:
 * a field it adds at a new version ends every sealed run with a 403.
 *
 * The CLI keeps the API's own name, since it sends some fields only there; a
 * proxy on this computer hands that one name to the gate, which is dialled on
 * to the fake model server. Needs the installs of
 * `scripts/install-resume-clis.sh` in `RESUME_CLIS_DIR`.
 */

const located = locateInstalls();
if (located.mustRun && !located.installs) throw new Error(located.problem!);

const API = 'api.anthropic.com';

describe.skipIf(!located.installs)('a sealed run’s model gate (real CLI)', { timeout: 120_000 }, () => {
  let model: FakeModelServer;
  let upstream: Server;
  let proxy: Server;
  let proxyUrl: string;
  let gateCa: string;
  const refused: string[] = [];
  const sockets = new Set<Socket>();

  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  };

  beforeAll(async () => {
    model = await startFakeModelServer();
    // The stand-in as the gate dials a real API: by address, with the API's name on its certificate.
    const theirs = constrainedTls('stand-in model (test)', [API]);
    upstream = createHttps({ cert: theirs.issue(API), key: theirs.key }, (req, res) => {
      const on = httpRequest(`${model.url}${req.url}`, { method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      req.pipe(on);
    });
    const port = await listen(upstream);
    const ours = constrainedTls('model gate (test)', [API]);
    gateCa = ours.ca;
    const signIns = new Set(signInHashes({ CLAUDE_CODE_OAUTH_TOKEN: FAKE_SETUP_TOKEN }));
    const gate = modelGate({ tls: ours, hosts: [API], signIns: () => signIns, dial: async () => ({ address: '127.0.0.1', port, ca: theirs.ca }), onError: (reason) => refused.push(reason) });
    proxy = createHttp((_req, res) => res.writeHead(403).end());
    proxy.on('connect', (req, socket: Socket, head) => {
      // Only the model's API is reachable; everything else the CLI looks for is not there.
      if (req.url !== `${API}:443`) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      gate.take(socket, head);
    });
    proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
  }, 30_000);

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    proxy?.close();
    upstream?.closeAllConnections?.();
    upstream?.close();
    await model?.close();
  });

  /** The installed CLI. Where macOS can, it also runs with no network but this computer. */
  const offline = (home: string): Installs => {
    const real = located.installs!.bin('claude', RESUME_CLAUDE_VERSIONS[0]!);
    if (process.platform !== 'darwin') return located.installs!;
    const rules = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))';
    const bin = join(home, 'claude');
    writeFileSync(bin, `#!/bin/sh\nexec /usr/bin/sandbox-exec -p '${rules}' '${real}' "$@"\n`);
    chmodSync(bin, 0o755);
    return { ...located.installs!, bin: () => bin };
  };

  // A trial runs on haiku and a real run on the automation's own model, which change what the CLI asks for.
  it.each(['haiku', 'sonnet', 'opus'])('takes every turn request the pinned claude sends on %s, through a tool call and a continued chat', async (alias) => {
    const machine = await makeMachine(`sealed-${alias}`);
    const ca = join(machine.home, 'gate-ca.pem');
    writeFileSync(ca, gateCa);
    const installs = offline(machine.home);
    const run = async (prompt: string, sessionId: string | null) => {
      const turn = turnFor({ harness: 'claude', machine, serverUrl: '', prompt, sessionId, gates: true });
      // As a sealed run has it: the person's sign-in, the API's own name, and the gate's certificate.
      const env: Record<string, string> = { ...turn.env, CLAUDE_CODE_OAUTH_TOKEN: FAKE_SETUP_TOKEN, NODE_EXTRA_CA_CERTS: ca, HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl };
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_BASE_URL;
      const out = await cliRunner(installs, 'claude', RESUME_CLAUDE_VERSIONS[0]!)({ ...turn, args: [...turn.args, '--model', alias], env });
      return { ...out, reply: replyText('claude', out.stdout) };
    };
    model.reset();
    refused.length = 0;

    const first = await run('FAKE-TOOL: echo through-the-gate', null);
    expect(refusedTurns()).toEqual([]);
    expect(first.reply, first.stdout.slice(-2000) + first.stderr.slice(-2000)).toContain('tool done');

    const sessionId = /"session_id":"([0-9a-f-]+)"/.exec(first.stdout)![1]!;
    const second = await run('and again', sessionId);
    expect(refusedTurns()).toEqual([]);
    expect(second.exitCode, second.stdout.slice(-2000)).toBe(0);

    // The field that ended a real run. The CLI sends it on the API's own name only, so without it this test is worth nothing.
    expect(model.modelRequests().some((r) => (r.body as { diagnostics?: unknown }).diagnostics)).toBe(true);
  });

  /** What the gate refused of a turn. The CLI's other calls (settings, telemetry) are refused too, and it goes on without them. */
  const refusedTurns = () => refused.filter((reason) => !reason.endsWith('only to run a turn'));
});
