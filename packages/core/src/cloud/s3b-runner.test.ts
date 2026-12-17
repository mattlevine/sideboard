import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockCloud } from './client/client-flows.js';
import { ConnectorRunner, directLauncher } from './host/connector-launch.js';
import type { EdgeSessionView } from '../mcp/http/connector-ipc.js';
import { until } from './testing/cloud-stack.js';
import { connectorEnv, type ConnectorEnv } from './testing/connector-env.js';

/**
 * S3b-c, the security review of #627: the runner's Lock wait (9), the relay
 * capability re-checked on every start (10), and bounded renewal retries
 * (11). The child is a stub process that holds the IPC socket the way the real
 * one does; the real child and tunnel are the edge e2e's.
 */

let env: ConnectorEnv | null = null;
let runner: ConnectorRunner | null = null;
afterEach(async () => {
  runner?.close();
  runner = null;
  await env?.close();
  env = null;
});

const dir = mkdtempSync(join(tmpdir(), 's3b-runner-'));
/** A stub child: holds fd 3; on `shutdown` it exits, unless it is the stubborn one, which ignores SIGTERM too. */
function stub(stubborn: boolean): string {
  const file = join(dir, stubborn ? 'stubborn.cjs' : 'polite.cjs');
  writeFileSync(
    file,
    `const s = new (require('net').Socket)({ fd: 3, readable: true, writable: true });
${stubborn ? "process.on('SIGTERM', () => {});" : ''}
s.on('data', (d) => { if (${stubborn ? 'false' : 'true'} && String(d).includes('"shutdown"')) process.exit(0); });
s.on('error', () => {});
setInterval(() => {}, 1 << 30);
require('fs').writeFileSync(${JSON.stringify(join(dir, 'ready'))}, String(process.pid));`,
  );
  return file;
}

/** The stub's pid once it has set up (its SIGTERM handler included): a Lock before that would just kill it. */
async function stubReady(r: ConnectorRunner): Promise<number> {
  await until(() => Boolean(r.childPid) && existsSync(join(dir, 'ready')) && readFileSync(join(dir, 'ready'), 'utf8') === String(r.childPid), 10_000, 'stub ready');
  return r.childPid!;
}

/** A self-signed certificate and key, as ACME would hand back. */
function selfSigned(host: string): { key: string; cert: string } {
  const key = join(dir, `${host}.key`);
  const cert = join(dir, `${host}.crt`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${host}`], { stdio: 'ignore' });
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
}

const session = (): EdgeSessionView => ({
  host: 'm-abcdefghjkmn.mcp.example.test',
  mcpUrl: 'https://m-abcdefghjkmn.mcp.example.test/mcp',
  tunnelUrl: 'ws://127.0.0.1:1/tunnel',
  acmeDirectory: 'https://acme.example.test/dir',
  credential: 'c',
  dnsCredential: 'd',
  expiresAt: Date.now() + 10 * 60_000,
  relayOrigin: 'http://127.0.0.1:1',
});

function start(e: ConnectorEnv, child: string, extra: Partial<ConstructorParameters<typeof ConnectorRunner>[1]> = {}) {
  const r = new ConnectorRunner(e.stack.host, { launcher: directLauncher(child), relayOrigin: 'http://127.0.0.1:1', edgeSession: async () => session(), issue: async () => selfSigned('m-abcdefghjkmn.mcp.example.test'), pollMs: 50, ...extra });
  r.start();
  return r;
}

describe('S3b review of #627: the runner', () => {
  it('(s3b check 3, partial: a stub child; the real tunnel is the edge e2e’s) Lock says the tunnel closed only after the child exited', async () => {
    env = await connectorEnv();
    runner = start(env, stub(false));
    const pid = await stubReady(runner);
    await lockCloud(env.phone, { hostWaitMs: 5000 });
    expect(env.phone.lockStatement).toMatchObject({ kind: 'lock-confirm', connector: { tunnelClosed: true } });
    // The child was gone before the host signed.
    expect(() => process.kill(pid, 0)).toThrow();
  }, 30_000);

  it('(s3b check 3, partial: a stub child) a child that does not exit within the bound makes Lock say tunnelClosed: false', async () => {
    env = await connectorEnv();
    runner = start(env, stub(true));
    await stubReady(runner);
    await lockCloud(env.phone, { hostWaitMs: 5000 });
    expect(env.phone.lockStatement).toMatchObject({ kind: 'lock-confirm', connector: { tunnelClosed: false } });
    expect(env.stack.host.store.audit().find((a) => a.event === 'locked')?.data).toMatchObject({ tunnelClosed: false });
  }, 30_000);

  it('(s3b check 13) every start re-checks the relay’s log-kinds-open: after a restart against a relay without it, the child does not start', async () => {
    const features = ['device-kinds', 'enroll', 'log-kinds-open'];
    env = await connectorEnv({ relayFeatures: features });
    runner = start(env, stub(false));
    await until(() => Boolean(runner!.childPid), 10_000, 'child');
    runner.close();
    // The relay loses the feature (a downgrade); Assistants is still on in the host's settings.
    features.splice(features.indexOf('log-kinds-open'), 1);
    runner = start(env, stub(false));
    await until(() => runner!.status.state === 'error', 10_000, 'refused');
    expect(runner.status.error).toMatch(/log-kinds-open/);
    expect(runner.childPid).toBeUndefined();
    // Settings → Cloud → Assistants shows why (security review, finding 14).
    expect(env.stack.host.connector.view().runner).toMatchObject({ state: 'error', error: expect.stringMatching(/log-kinds-open/) });
    expect(env.stack.host.store.audit().filter((a) => a.event === 'connector-start-failed').at(-1)?.data.reason).toMatch(/log-kinds-open/);
  }, 30_000);

  it('a failed renewal is retried, a bounded number of times, while the current certificate still works', async () => {
    env = await connectorEnv();
    let issued = 0;
    const issue = async () => {
      issued += 1;
      if (issued > 1) throw new Error('ACME is down');
      return selfSigned('m-abcdefghjkmn.mcp.example.test');
    };
    runner = start(env, stub(false), { issue, renewRetryMs: [20, 20, 20] });
    await until(() => Boolean(runner!.childPid), 10_000, 'child');
    // Renewal time: the first try and three retries, then no more; the child keeps serving the current certificate.
    (runner as unknown as { renew(gen: number, attempt: number): void }).renew((runner as unknown as { generation: number }).generation, 0);
    await until(() => issued === 5, 5000, 'retries');
    await new Promise((r) => setTimeout(r, 200));
    expect(issued).toBe(5);
    expect(runner.childPid).toBeDefined();
    expect(env.stack.host.store.audit().filter((a) => a.event === 'connector-renewal-failed').map((a) => a.data.retry)).toEqual([true, true, true, false]);
  }, 30_000);
});
