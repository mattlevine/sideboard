import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveCloudHost, resumeSession, revokeSecret, workspaceOp } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { askForDeviceCode, openSignInAsks, readCloudSignIns, sendCodexSignIn } from './client/sign-in.js';
import { parseCodexAuth, sandboxCodexAuth, tokenExpiry } from './codex-auth.js';
import { loginCodex, removeOpenCodexHomes, sweepCodexHomes } from './codex-cli.js';
import { codexSignIns } from './host/codex-sign-in.js';
import { MacClientStore } from './mac-state.js';
import { macSignIns } from './mac-sign-in.js';
import { signInItemId } from './sign-in.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { FAKE_DEVICE_CODE, FAKE_DEVICE_URL, fakeCodex, fakeCodexAuth, fakeJwt, type FakeCodex } from './testing/fake-codex.js';
import { approveAsOwner } from './testing/flows.js';
import { filesHolding, standIn, type Spawned } from './testing/sign-in.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import { codexSignInRejected } from './workspace/harness-launch.js';

/**
 * Codex in the cloud runs on the person's ChatGPT subscription
 * (docs/system/self-hosted-cloud.md §22, slice SL3): a real cloud host, router
 * and workspace host; `codex` and the agent are stand-ins. Made-up tokens.
 */

/** Every made-up refresh token starts with this: none may leave the host. */
const REFRESH = 'fake-refresh-not-real';
const rejected = JSON.stringify({ type: 'turn.failed', error: { message: 'Your access token could not be refreshed. Please log out and sign in again.' } });
const apiKey = { id: 'env:/a:OPENAI_API_KEY', project: '/a', name: 'OPENAI_API_KEY', kind: 'env' as const, version: 1, value: 'sk-fake-not-real', cloudOnly: true, cloudOnlyConfirmed: true };

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out: ${what}`);
}

describe('cloud Codex runs on the ChatGPT sign-in', { timeout: 60_000 }, () => {
  let stack: CloudStack | undefined;
  let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;
  let fake: FakeCodex;
  const dirs: string[] = [];

  afterEach(async () => {
    await ws?.close();
    ws = undefined;
    if (stack) await codexSignIns(stack!.host).settled();
    await stack?.close();
    stack = undefined;
    fake?.remove();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function start(opts: { signIn?: boolean; items?: Parameters<typeof approveAsOwner>[1] } = {}) {
    fake = fakeCodex();
    stack = await startCloudStack();
    const { mac, result } = await approveAsOwner(stack, opts.items ?? []);
    expect(result.ok).toBe(true);
    ws = await startWorkspaces(stack, { signIn: false, codex: fake.cli });
    if (opts.signIn) expect(await sendCodexSignIn(mac, fakeCodexAuth(1))).toMatchObject({ ok: true });
    return mac;
  }

  async function machine(spawned: Spawned[], opts: { project?: string; behavior?: Parameters<typeof standIn>[1] } = {}): Promise<TestMachine> {
    const m = await ws!.machine({ project: opts.project ?? '/a', agent: 'codex', spawner: standIn(spawned, opts.behavior) });
    m.start();
    await until(() => m.host.connected, 5000, 'connected');
    return m;
  }

  /** Send, and wait for that turn to end (or, with `running`, for its process to start). */
  async function send(mac: CloudClient, m: TestMachine, spawned: Spawned[], opts: { running?: boolean } = {}): Promise<void> {
    const before = m.host.store.chat('c')?.turns.length ?? 0;
    const starts = spawned.length;
    expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c', text: 'do it' })).view).toBe('applied');
    if (opts.running) return until(() => spawned.length > starts, 10_000, 'harness started');
    await until(() => (m.host.store.chat('c')?.turns.length ?? 0) > before && m.host.runningTurns() === 0, 10_000, 'turn ended');
  }

  const authFile = (m: TestMachine) => join(m.dir, 'creds', 'codex', 'auth.json');
  const onSprite = (m: TestMachine) => (existsSync(authFile(m)) ? (JSON.parse(readFileSync(authFile(m), 'utf8')) as { tokens: { access_token: string; refresh_token: string } }).tokens : null);
  const held = () => parseCodexAuth(stack!.host.store.vault().items.find((i) => i.id === signInItemId('codex'))?.value);
  const state = async (mac: CloudClient) => (await readCloudSignIns(mac))!.services[1]!;
  const asks = async (mac: CloudClient) => {
    await mac.catchUp();
    return openSignInAsks(mac);
  };
  /** Make the stored token old enough to be renewed. */
  const age = () => {
    const vault = stack!.host.store.vault();
    stack!.host.store.saveVault({ ...vault, items: vault.items.map((i) => (i.id === signInItemId('codex') ? { ...i, refreshedAt: Date.now() - 30 * 24 * 3600_000 } : i)) });
  };
  const refreshes = () => fake.calls().filter((c) => c.startsWith('refresh ')).length;

  it('a turn with no sign-in does not start, even with an API key present, and Needs you asks', async () => {
    const mac = await start({ items: [apiKey] });
    const spawned: Spawned[] = [];
    const m = await machine(spawned);
    await send(mac, m, spawned);
    expect(spawned).toEqual([]);
    expect(JSON.stringify(m.host.store.transcript('c'))).toContain('no ChatGPT sign-in on your cloud host');
    expect(await asks(mac)).toMatchObject([{ service: 'codex', reason: 'missing', title: 'Sign in to ChatGPT for your cloud' }]);
    expect(await state(mac)).toEqual({ service: 'codex', state: 'none', version: null });
  });

  it('the Mac hands the login to the host, and no refresh token stays anywhere else', async () => {
    fake = fakeCodex();
    stack = await startCloudStack();
    const macDir = mkdtempSync(join(tmpdir(), 'cloud-mac-'));
    dirs.push(macDir);
    const mac = stack!.client({ mode: 'owner', ownerSecret: stack!.ownerSecret, execKey: stack!.execKey(), store: new MacClientStore(macDir) });
    await mac.connect();
    await mac.openSession();
    expect((await approveCloudHost(mac, { ownerSecret: stack!.ownerSecret, items: [apiKey], onCommitted: () => {} })).ok).toBe(true);
    ws = await startWorkspaces(stack, { signIn: false, codex: fake.cli });
    // The Mac's own flow: `codex login` in a home made for it, handed over.
    expect(await macSignIns(() => mac, () => {}, () => fake.cli).addCodex()).toMatchObject({ ok: true });
    expect(fake.calls()).toEqual(['login-browser']);
    expect(held()!.tokens.refresh_token).toBe(`${REFRESH}-login`);
    expect(held()!.OPENAI_API_KEY).toBeNull();
    const spawned: Spawned[] = [];
    const m = await machine(spawned);
    await send(mac, m, spawned);

    // The Sprite's file: the access token, an empty refresh token, on the creds tmpfs behind a link.
    expect(onSprite(m)).toMatchObject({ access_token: held()!.tokens.access_token, refresh_token: '' });
    expect(lstatSync(join(m.dir, 'home', '.codex', 'auth.json')).isSymbolicLink()).toBe(true);
    expect(spawned[0]!.env.SIDEBOARD_CODEX_AUTH).toBeUndefined();
    expect(Object.keys(spawned[0]!.env).filter((k) => /^(OPENAI_|CODEX_API_KEY)/.test(k))).toEqual([]);
    for (const dir of [macDir, stack!.dir, m.dir]) expect(filesHolding(dir, REFRESH)).toEqual([]);
    for (const text of [JSON.stringify(mac.state), stack!.relayLog.join('\n'), JSON.stringify(stack!.host.store.audit()), JSON.stringify(await mac.request({ type: 'status' }, ['status']))]) {
      expect(text).not.toContain(REFRESH);
      expect(text).not.toContain(held()!.tokens.access_token);
    }
  });

  it('one refresher: launches at once make one refresh, saved before it is handed out', async () => {
    const mac = await start({ signIn: true });
    const first = held()!.tokens.access_token;
    const spawned: Spawned[] = [];
    const a = await machine(spawned);
    const b = await machine(spawned, { project: '/b' });
    fake.set('delay', '300');
    age();
    await Promise.all([send(mac, a, spawned), send(mac, b, spawned)]);
    expect(refreshes()).toBe(1);
    expect(held()!.tokens.refresh_token).toBe(`${REFRESH}-r1`);
    // The host's refresh process loads none of the account's apps or plugins.
    expect(fake.appServerArgs()).toContain('features.plugins=false');
    for (const m of [a, b]) expect(onSprite(m)!.access_token).toBe(held()!.tokens.access_token);
    expect(held()!.tokens.access_token).not.toBe(first);
    expect((await state(mac)).state).toBe('signed-in');
  });

  it('two running workspaces keep running across a refresh, and get the new file', async () => {
    const mac = await start({ signIn: true });
    const one: Spawned[] = [];
    const two: Spawned[] = [];
    const a = await machine(one, { behavior: () => ({ hold: true }) });
    const b = await machine(two, { project: '/b', behavior: () => ({ hold: true }) });
    await send(mac, a, one, { running: true });
    await send(mac, b, two, { running: true });
    // Connected, but no launch has put a credential there yet (§7): a refresh sends it nothing.
    const idle = await machine([], { project: '/c' });
    const first = held()!.tokens.access_token;
    age();
    await codexSignIns(stack!.host).ensureFresh();
    expect(held()!.tokens.access_token).not.toBe(first);
    await until(() => [a, b].every((m) => onSprite(m)?.access_token === held()!.tokens.access_token), 5000, 'both files replaced');
    for (const m of [a, b]) {
      expect(onSprite(m)!.refresh_token).toBe('');
      expect(m.host.runningTurns()).toBe(1);
      expect(filesHolding(m.dir, REFRESH)).toEqual([]);
    }
    expect([one[0]!.killed, two[0]!.killed]).toEqual([false, false]);
    expect(existsSync(authFile(idle))).toBe(false);
    for (const run of [one[0]!, two[0]!]) run.killed = true;
  });

  it('writes of the sign-in file that arrive together all succeed, and the last one stays', async () => {
    await start({ signIn: true });
    const m = await machine([]);
    const host = m.host as unknown as { signInFile(auth: string | null): Promise<void> };
    const copy = (n: number) => sandboxCodexAuth(parseCodexAuth(fakeCodexAuth(n))!);
    const copies = Array.from({ length: 31 }, (_, n) => copy(n));
    const writes = copies.slice(0, 30).map((c) => host.signInFile(c));
    expect((await Promise.allSettled(writes)).filter((w) => w.status === 'rejected')).toEqual([]);
    expect(readFileSync(authFile(m), 'utf8')).toBe(copies[29]);
    // A removal asked after a write is not undone by it.
    await Promise.all([host.signInFile(copies[30]!), host.signInFile(null)]);
    expect(existsSync(authFile(m))).toBe(false);
  });

  it('a host restart keeps the sign-in', async () => {
    const mac = await start({ signIn: true });
    const stored = held();
    await ws!.close();
    mac.close();
    await stack!.startHost();
    await until(() => stack!.host.relayMerged, 5000, 'restarted');
    ws = await startWorkspaces(stack!, { signIn: false, codex: fake.cli });
    await resumeSession(mac);
    expect(held()).toEqual(stored);
    expect((await state(mac)).state).toBe('signed-in');
    const spawned: Spawned[] = [];
    const m = await machine(spawned);
    await send(mac, m, spawned);
    expect(spawned).toHaveLength(1);
    expect(onSprite(m)!.access_token).toBe(stored!.tokens.access_token);
  });

  it('Revoke signs the login out, removes the files and stops both, and nothing starts after', async () => {
    const mac = await start({ signIn: true, items: [apiKey] });
    const one: Spawned[] = [];
    const two: Spawned[] = [];
    const a = await machine(one, { behavior: () => ({ hold: true }) });
    const b = await machine(two, { project: '/b', behavior: () => ({ hold: true }) });
    await send(mac, a, one, { running: true });
    await send(mac, b, two, { running: true });
    const { version } = await state(mac);
    expect((await revokeSecret(mac, signInItemId('codex'), version!)).state).toBe('revoked-on-host');
    await until(() => one[0]!.killed && two[0]!.killed, 5000, 'both launches ended');
    await until(() => !existsSync(authFile(a)) && !existsSync(authFile(b)), 5000, 'files removed');
    await codexSignIns(stack!.host).settled();
    expect(fake.calls()).toContain(`logout ${REFRESH}-1`);
    expect(held()).toBeNull();
    expect((await state(mac)).state).toBe('none');
    await until(() => a.host.runningTurns() === 0 && b.host.runningTurns() === 0, 5000, 'turns ended');
    await send(mac, a, one);
    await send(mac, b, two);
    expect([one.length, two.length]).toEqual([1, 1]);
    expect(await asks(mac)).toMatchObject([{ service: 'codex', reason: 'missing' }]);
  });

  it('Revoke reaches a workspace that is away at that moment: its Codex agent is killed and its file removed', async () => {
    const mac = await start({ signIn: true });
    const spawned: Spawned[] = [];
    const m = await machine(spawned, { behavior: () => ({ hold: true }) });
    await send(mac, m, spawned, { running: true });
    stack!.host.router.control(m.machineId)!.close('test');
    await until(() => !stack!.host.router.control(m.machineId), 5000, 'away');
    const { version } = await state(mac);
    expect((await revokeSecret(mac, signInItemId('codex'), version!)).state).toBe('revoked-on-host');
    expect([spawned[0]!.killed, onSprite(m) === null]).toEqual([false, false]);
    await until(() => spawned[0]!.killed && onSprite(m) === null, 10_000, 'ended and removed on reconnect');
  });

  it('a sign-out that did not reach OpenAI is not recorded as signed out', async () => {
    const mac = await start({ signIn: true });
    fake.set('logout', 'fail');
    const { version } = await state(mac);
    await revokeSecret(mac, signInItemId('codex'), version!);
    await codexSignIns(stack!.host).settled();
    const events = JSON.stringify(stack!.host.store.audit());
    expect(events).toContain('sign-in-sign-out-failed');
    expect(events).not.toContain('sign-in-signed-out');
    expect(await loginCodex(fake.cli, { mode: 'browser', use: async () => false })).toEqual({ ok: false, reason: 'not-kept', signedOut: false });
  });

  /** The Mac's flow against a host whose answers can be lost. */
  async function lossy(lose: (message: { type: string; kind?: string }) => 'answer' | 'request' | null) {
    const mac = await start();
    const real = mac.request.bind(mac);
    mac.request = (async (message: { type: string; kind?: string }, ...rest: unknown[]) => {
      const lost = lose(message);
      if (lost === 'request') throw new Error('lost on the way');
      const reply = await (real as (...args: unknown[]) => Promise<unknown>)(message, ...rest);
      if (lost === 'answer') throw new Error('lost on the way back');
      return reply;
    }) as typeof mac.request;
    return { mac, signIns: macSignIns(() => mac, () => {}, () => fake.cli) };
  }

  it('a lost answer for a sign-in the host took does not sign the Mac’s login out', async () => {
    const { signIns } = await lossy((m) => (m.type === 'op' && m.kind === 'sign-in' ? 'answer' : null));
    expect(await signIns.addCodex()).toMatchObject({ ok: true });
    expect(held()!.tokens.refresh_token).toBe(`${REFRESH}-login`);
    expect(fake.calls()).toEqual(['login-browser']);
  });

  it('a sign-in that never reached the host is signed out again', async () => {
    const { signIns } = await lossy((m) => (m.type === 'op' && m.kind === 'sign-in' ? 'request' : null));
    expect(await signIns.addCodex()).toEqual({ ok: false, message: expect.stringContaining('did not get the sign-in') });
    expect(fake.calls()).toEqual(['login-browser', `logout ${REFRESH}-login`]);
  });

  it('a host that cannot be asked keeps the login and says what to check', async () => {
    const { signIns } = await lossy((m) => (m.type === 'op' && m.kind === 'sign-in' ? 'answer' : m.type === 'op-status' ? 'request' : null));
    expect(await signIns.addCodex()).toEqual({ ok: false, message: expect.stringContaining('was not signed out') });
    expect(fake.calls()).toEqual(['login-browser']);
  });

  it('a Cancel the sign-out could not follow says to check chatgpt.com', async () => {
    const { signIns } = await lossy(() => null);
    fake.set('login', 'linger');
    fake.set('logout', 'fail');
    const adding = signIns.addCodex();
    await until(() => fake.home() !== '' && existsSync(join(fake.home(), 'auth.json')), 5000, 'saved');
    signIns.cancelCodex();
    expect(await adding).toEqual({ ok: false, message: expect.stringMatching(/cancelled.*chatgpt\.com/) });
    expect(held()).toBeNull();
  });

  it('only the homes of processes that are gone are swept', async () => {
    const base = mkdtempSync(join(tmpdir(), 'cloud-sweep-'));
    dirs.push(base);
    const dead = spawnSync(process.execPath, ['-e', '']).pid!;
    for (const name of [`sb-codex-${dead}-gone`, `sb-codex-${process.pid}-mine`, `sb-codex-${process.ppid}-running`, 'sb-codex-other']) mkdirSync(join(base, name));
    await sweepCodexHomes(() => ({}), base);
    expect(readdirSync(base).sort()).toEqual([`sb-codex-${process.pid}-mine`, `sb-codex-${process.ppid}-running`, 'sb-codex-other'].sort());
  });

  it('quitting mid sign-in leaves no login folder behind', async () => {
    fake = fakeCodex();
    const homes = () => readdirSync(existsSync('/dev/shm') ? '/dev/shm' : tmpdir()).filter((n) => n.startsWith(`sb-codex-${process.pid}-`));
    // A device login waits for the person, and nobody approves this one.
    const login = loginCodex(fake.cli, { mode: 'device', use: async () => true });
    await eventually(async () => homes().length === 1, 'a login home');
    removeOpenCodexHomes();
    expect(homes()).toEqual([]);
    expect(await login).toMatchObject({ ok: false });
  });

  it('a workspace that was away gets the current file, or none, when it connects again', async () => {
    const mac = await start({ signIn: true });
    const spawned: Spawned[] = [];
    const m = await machine(spawned);
    await send(mac, m, spawned);
    await m.stop();
    age();
    await codexSignIns(stack!.host).ensureFresh();
    expect(onSprite(m)!.access_token).not.toBe(held()!.tokens.access_token);
    m.start();
    await until(() => onSprite(m)?.access_token === held()!.tokens.access_token, 10_000, 'file replaced');
    await m.stop();
    const { version } = await state(mac);
    await revokeSecret(mac, signInItemId('codex'), version!);
    expect(onSprite(m)).not.toBeNull();
    m.start();
    await until(() => !existsSync(authFile(m)), 10_000, 'file removed');
  });

  it('a refused token is renewed first, and a second refusal asks the person', async () => {
    const mac = await start({ signIn: true });
    const spawned: Spawned[] = [];
    const m = await machine(spawned, { behavior: () => ({ say: rejected }) });
    await send(mac, m, spawned);
    await until(() => held()!.tokens.refresh_token === `${REFRESH}-r1`, 10_000, 'renewed');
    await codexSignIns(stack!.host).settled();
    expect(await asks(mac)).toEqual([]);
    await send(mac, m, spawned);
    await eventually(async () => (await asks(mac)).some((a) => a.reason === 'rejected'), 'asked');
    expect(refreshes()).toBe(1);
    expect((await state(mac)).state).toBe('rejected');
    await until(() => !existsSync(authFile(m)), 5000, 'file removed');
    await send(mac, m, spawned);
    expect(spawned).toHaveLength(2);

    // Signing in again clears it, and the old login is signed out.
    expect(await sendCodexSignIn(mac, fakeCodexAuth(2))).toMatchObject({ ok: true });
    await codexSignIns(stack!.host).settled();
    expect(fake.calls()).toContain(`logout ${REFRESH}-r1`);
    expect(await asks(mac)).toEqual([]);
  });

  it('a login OpenAI has ended asks for a new one; an outage keeps the token until it is too old', async () => {
    const mac = await start({ signIn: true });
    fake.set('refresh', 'fail');
    age();
    const spawned: Spawned[] = [];
    const m = await machine(spawned);
    await send(mac, m, spawned);
    expect(spawned).toHaveLength(1);
    expect(held()!.tokens.refresh_token).toBe(`${REFRESH}-1`);

    // Nearly over and still not renewed: no turn starts on it.
    const vault = stack!.host.store.vault();
    const short = { ...held()!, tokens: { ...held()!.tokens, access_token: fakeJwt('short', 60) } };
    stack!.host.store.saveVault({ ...vault, items: vault.items.map((i) => (i.id === signInItemId('codex') ? { ...i, value: JSON.stringify(short) } : i)) });
    await send(mac, m, spawned);
    expect(spawned).toHaveLength(1);
    expect(JSON.stringify(m.host.store.transcript('c'))).toContain('could not renew the ChatGPT sign-in');

    fake.set('refresh', 'rejected');
    await codexSignIns(stack!.host).ensureFresh(true);
    expect((await state(mac)).state).toBe('rejected');
    expect(await asks(mac)).toMatchObject([{ reason: 'rejected', title: 'Sign in to ChatGPT again' }]);
  });

  it('a device code reaches Needs you, and approving it signs in', async () => {
    const mac = await start();
    expect(await askForDeviceCode(mac)).toMatchObject({ ok: true });
    await eventually(async () => (await asks(mac)).some((a) => a.reason === 'device'), 'code shown');
    expect(await asks(mac)).toMatchObject([{ service: 'codex', reason: 'device', url: FAKE_DEVICE_URL, code: FAKE_DEVICE_CODE }]);
    fake.set('login', 'approve');
    await eventually(async () => (await state(mac)).state === 'signed-in', 'signed in');
    await codexSignIns(stack!.host).settled();
    expect(await asks(mac)).toEqual([]);
    expect(held()!.tokens.refresh_token).toBe(`${REFRESH}-login`);
  });

  it('only a ChatGPT login is taken, only from the sign-in field', async () => {
    const mac = await start({ items: [{ ...apiKey, id: 'env::SIDEBOARD_CODEX_AUTH', project: '', name: 'SIDEBOARD_CODEX_AUTH', value: fakeCodexAuth(9) }] });
    expect(stack!.host.store.vault().items).toEqual([]);
    expect(await sendCodexSignIn(mac, JSON.stringify({ OPENAI_API_KEY: 'sk-fake-not-real' }))).toMatchObject({ ok: false, message: expect.stringContaining('not a ChatGPT sign-in') });
    expect((await state(mac)).state).toBe('none');
  });

  it('a browser login the host does not take is signed out again; a cancelled one says so', async () => {
    fake = fakeCodex();
    expect(await loginCodex(fake.cli, { mode: 'browser', use: async () => false })).toEqual({ ok: false, reason: 'not-kept', signedOut: true });
    expect(fake.calls()).toEqual(['login-browser', `logout ${REFRESH}-login`]);
    fake.set('login', '');
    const abort = new AbortController();
    const running = loginCodex(fake.cli, { mode: 'browser', signal: abort.signal, use: async () => true });
    setTimeout(() => abort.abort(), 200);
    expect(await running).toEqual({ ok: false, reason: 'cancelled' });
  });
});

describe('the ChatGPT login’s shapes', () => {
  it('a workspace’s copy keeps only the fields Codex reads, with no refresh token or API key', () => {
    const login = JSON.parse(fakeCodexAuth(3));
    const full = parseCodexAuth(JSON.stringify({ ...login, OPENAI_API_KEY: 'sk-fake-not-real', later_secret: 'fake-extra-not-real', tokens: { ...login.tokens, device_secret: 'fake-extra-not-real' } }))!;
    const copy = JSON.parse(sandboxCodexAuth(full));
    expect(Object.keys(copy).sort()).toEqual(['OPENAI_API_KEY', 'auth_mode', 'last_refresh', 'tokens']);
    expect(Object.keys(copy.tokens).sort()).toEqual(['access_token', 'account_id', 'id_token', 'refresh_token']);
    expect(copy).toMatchObject({ OPENAI_API_KEY: null, auth_mode: 'chatgpt', tokens: { access_token: full.tokens.access_token, refresh_token: '', account_id: 'fake-account' } });
    expect(tokenExpiry(full.tokens.access_token)).toBeGreaterThan(Date.now() + 239 * 3600_000);
    for (const bad of ['', '{}', 'not json', JSON.stringify({ tokens: { id_token: 'a', access_token: 'b', refresh_token: '' } }), 7]) expect(parseCodexAuth(bad)).toBeNull();
  });

  it('only a failed turn’s refused token counts as a rejection', () => {
    expect(codexSignInRejected(rejected)).toBe(true);
    expect(codexSignInRejected(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized' } }))).toBe(true);
    expect(codexSignInRejected(JSON.stringify({ type: 'turn.failed', error: { message: 'stream disconnected' } }))).toBe(false);
    expect(codexSignInRejected(JSON.stringify({ type: 'item.completed', item: { text: '401 Unauthorized' } }))).toBe(false);
    expect(codexSignInRejected('401 Unauthorized')).toBe(false);
  });
});
