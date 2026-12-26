import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FAKE_ANTHROPIC_KEY, FAKE_OPENAI_KEY, FAKE_SETUP_TOKEN, startFakeModelServer, type FakeModelServer } from '../mirror/testing/fake-model-server.js';
import { locateInstalls, makeMachine, type Machine } from '../mirror/testing/resume-rig.js';
import { RESUME_CLAUDE_VERSIONS, RESUME_CODEX_VERSIONS } from '../mirror/resume-versions.js';
import type { CloudClient } from './client/cloud-client.js';
import { answerWorkspaceAsk, workspaceOp } from './client/client-flows.js';
import { openSignInAsks } from './client/sign-in.js';
import { parseCodexAuth } from './codex-auth.js';
import { logoutCodex, type CodexCli } from './codex-cli.js';
import { codexSignIns } from './host/codex-sign-in.js';
import { readWorkspacePage } from './client/queue-client.js';
import { cloudDocsIn, rowDocId } from './cloud-docs.js';
import { macCloudDocs } from './mac-docs.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { fakeCodexAuth, fakeJwt, offlineCodexConfig } from './testing/fake-codex.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { filesHolding } from './testing/sign-in.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';
import { DirectSpawner, type AgentSpawner } from './workspace/agent-spawner.js';
import type { CloudAskView } from './workspace-rows.js';

/**
 * F2 with the real CLIs (docs/system/self-hosted-cloud.md §26.1): a cloud
 * workspace's turn, run by the pinned `claude` and `codex` against the fake
 * model server, asks its person and goes on with their signed answer. Needs
 * the installs of `scripts/install-resume-clis.sh` in `RESUME_CLIS_DIR`.
 */

const located = locateInstalls();
if (located.mustRun && !located.installs) throw new Error(located.problem!);

const QUESTION = { questions: [{ question: 'Which one?', header: 'Pick', options: [{ label: 'Apple' }, { label: 'Banana' }] }] };
const call = (tool: string, input: unknown) => `FAKE-CALL: ${tool} ${JSON.stringify(input)}`;

describe.skipIf(!located.installs)('a cloud turn asks its person (real CLIs)', { timeout: 120_000 }, () => {
  let model: FakeModelServer;
  let stack: CloudStack;
  let ws: Awaited<ReturnType<typeof startWorkspaces>>;
  let mac: CloudClient;
  let phone: CloudClient;

  let tokenServer: Server;
  let tokenUrl: string;
  let revokeUrl: string;
  /** What OpenAI's stand-in answers a sign-out with, and how many it got. */
  let revokeStatus = 200;
  let revokes = 0;
  const scratch = mkdtempSync(join(tmpdir(), 'cloud-cli-'));

  /** The cloud host's `codex`, for its refreshes. Where macOS can, it also runs with no network but this computer. */
  const hostCodex = (): CodexCli => {
    const real = located.installs!.bin('codex', RESUME_CODEX_VERSIONS[0]!);
    const offline = '(version 1)(allow default)(deny network*)(allow network-bind (local ip "localhost:*"))(allow network-inbound (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))';
    const bin = join(scratch, 'codex');
    writeFileSync(bin, `#!/bin/sh\nexec /usr/bin/sandbox-exec -p '${offline}' '${real}' "$@"\n`);
    chmodSync(bin, 0o755);
    return { bin: process.platform === 'darwin' ? bin : real, env: { CODEX_REFRESH_TOKEN_URL_OVERRIDE: tokenUrl }, config: offlineCodexConfig(model.url) };
  };

  beforeAll(async () => {
    model = await startFakeModelServer();
    // OpenAI's token endpoint, for a made-up refresh token only.
    tokenServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (req.url === '/oauth/revoke') {
          revokes++;
          res.writeHead(revokeStatus, { 'content-type': 'application/json' });
          return void res.end(revokeStatus === 200 ? '{}' : '{"error":{"message":"made-up failure"}}');
        }
        const known = body.includes('fake-refresh-not-real');
        res.writeHead(known ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(known ? { id_token: fakeJwt('id-new'), access_token: fakeJwt('access-new'), refresh_token: 'fake-refresh-not-real-new' } : { error: 'invalid_grant' }));
      });
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    tokenUrl = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}/oauth/token`;
    revokeUrl = tokenUrl.replace('/oauth/token', '/oauth/revoke');
    stack = await startCloudStack();
    ({ mac } = await approveAsOwner(stack));
    phone = await addPhone(stack, mac);
    ws = await startWorkspaces(stack, located.installs ? { codex: hostCodex() } : {});
  }, 60_000);

  afterAll(async () => {
    await ws?.close();
    await codexSignIns(stack.host).settled();
    await stack?.close();
    await model?.close();
    tokenServer?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  /**
   * Claude and Codex run on the person's sign-ins (§22), and such a launch drops any base URL, so the stand-in API is
   * named after it (Codex: in its config). The made-up tokens never leave this computer: a closed proxy port for
   * Claude, and `offlineCodexConfig` for Codex, which ignores proxies.
   */
  const toModel = (): AgentSpawner => {
    const direct = new DirectSpawner();
    const offline = { HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' };
    return { spawn: (spec) => direct.spawn({ ...spec, env: { ...spec.env, ...offline, ANTHROPIC_BASE_URL: model.url, CODEX_REFRESH_TOKEN_URL_OVERRIDE: tokenUrl } }), killAll: () => direct.killAll() };
  };

  async function cloudMachine(agent: 'claude' | 'codex', autonomy: 'default' | 'full' = 'default'): Promise<{ m: TestMachine; home: Machine }> {
    const installs = located.installs!;
    const version = agent === 'claude' ? RESUME_CLAUDE_VERSIONS[0]! : RESUME_CODEX_VERSIONS[0]!;
    const home = await makeMachine(`${agent}-${autonomy}`);
    writeFileSync(join(home.codexHome, 'config.toml'), offlineCodexConfig(model.url));
    const m = await ws.machine({
      project: '/a',
      agent,
      autonomy,
      spawner: toModel(),
      baseEnv: {
        PATH: `${dirname(installs.bin(agent, version))}:${process.env.PATH}`,
        HOME: home.home,
        CLAUDE_CONFIG_DIR: home.claudeHome,
        CODEX_HOME: home.codexHome,
        ANTHROPIC_API_KEY: FAKE_ANTHROPIC_KEY,
        CODEX_API_KEY: FAKE_OPENAI_KEY,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
    });
    m.start();
    await waitFor(() => m.host.connected, 'connected');
    return { m, home };
  }

  async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 45_000): Promise<void> {
    const start = Date.now();
    while (!(await check())) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  const send = async (m: TestMachine, chatId: string, text: string, extra: Record<string, unknown> = {}) =>
    expect((await workspaceOp(mac, m.workspaceId, 'send', { chatId, text, ...extra })).view).toBe('applied');

  /** The open ask a device sees for this chat. */
  async function openAsk(m: TestMachine, chatId: string, device: CloudClient = mac): Promise<CloudAskView> {
    let found: CloudAskView | undefined;
    await waitFor(async () => {
      await device.catchUp();
      found = Object.values(device.state.rows?.[m.workspaceId]?.asks ?? {}).find((a) => a.chatId === chatId && !a.resolvedBy);
      return Boolean(found);
    }, `an open ask in ${chatId}`).catch((err: Error) => {
      throw new Error(`${err.message}\n${transcript(m, chatId).slice(-3000)}`);
    });
    return found!;
  }

  const turns = (m: TestMachine, chatId: string) => m.host.store.chat(chatId)!.turns;
  const done = (m: TestMachine, chatId: string, n = 1) => waitFor(() => turns(m, chatId).length === n && turns(m, chatId)[n - 1]!.state === 'done' && m.host.runningTurns() === 0, `turn ${n} of ${chatId}`);
  const transcript = (m: TestMachine, chatId: string) => JSON.stringify(m.host.store.transcript(chatId));

  it('claude: ask_user waits, and a signed answer continues the same turn', async () => {
    const { m } = await cloudMachine('claude');
    await send(m, 'q', call('mcp__sideboard__ask_user', QUESTION));
    const ask = await openAsk(m, 'q');
    expect(ask.content).toMatchObject({ kind: 'question', questions: [{ question: 'Which one?' }] });
    expect(m.host.runningTurns()).toBe(1);

    // Neither an unsigned answer nor a key nobody enrolled counts.
    const unsigned = await workspaceOp(mac, m.workspaceId, 'answer', { chatId: 'q', askId: ask.askId, answer: { decision: 'allow', values: ['Apple'] } });
    expect(unsigned).toMatchObject({ view: 'refused', outcome: { reason: 'Update Sideboard on this device and your cloud host' } });
    expect(m.host.store.ask(ask.askId)!.state).toBe('open');

    // The phone answers; the Mac sees who did.
    await openAsk(m, 'q', phone);
    expect((await answerWorkspaceAsk(phone, m.workspaceId, 'q', ask.askId, 'Banana')).view).toBe('applied');
    await done(m, 'q');
    expect(turns(m, 'q')).toHaveLength(1);
    expect(transcript(m, 'q')).toContain('Which one? → Banana');
    await mac.catchUp();
    expect(mac.state.rows![m.workspaceId]!.asks[ask.askId]).toMatchObject({ resolvedBy: phone.device.publicKey, answer: 'Banana' });
    // A second answer is told what was recorded.
    expect(await answerWorkspaceAsk(mac, m.workspaceId, 'q', ask.askId, 'Apple')).toMatchObject({ view: 'refused', outcome: { reason: 'already answered', answer: 'Banana' } });
  });

  it('claude: its own AskUserQuestion gets the signed answer in the same turn', async () => {
    const { m } = await cloudMachine('claude');
    await send(m, 'q', call('AskUserQuestion', { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'Apple', description: 'a' }, { label: 'Banana', description: 'b' }] }] }));
    const ask = await openAsk(m, 'q');
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'q', ask.askId, 'a pear')).view).toBe('applied');
    await done(m, 'q');
    expect(transcript(m, 'q')).toContain('a pear');
  });

  it('claude: a permission ask rule prompts under full autonomy, and allow or deny decides the command', async () => {
    const { m } = await cloudMachine('claude', 'full');
    const checkout = join(m.dir, 'checkout');
    mkdirSync(join(checkout, '.claude'), { recursive: true });
    writeFileSync(join(checkout, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(touch ask-me*)'], deny: ['Bash(touch never*)'] } }));

    await send(m, 'p', 'FAKE-TOOL: touch ask-me-yes');
    const first = await openAsk(m, 'p');
    expect(first.content).toMatchObject({ kind: 'permission', tool: 'Bash' });
    expect((first.content as { detail: string }).detail).toContain('touch ask-me-yes');
    expect(existsSync(join(checkout, 'ask-me-yes'))).toBe(false);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'p', first.askId, 'Allow')).view).toBe('applied');
    await done(m, 'p');
    expect(existsSync(join(checkout, 'ask-me-yes'))).toBe(true);

    await send(m, 'd', 'FAKE-TOOL: touch ask-me-no');
    const second = await openAsk(m, 'd');
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'd', second.askId, 'Deny')).view).toBe('applied');
    await done(m, 'd');
    expect(existsSync(join(checkout, 'ask-me-no'))).toBe(false);

    // A deny rule and an ordinary command never ask.
    await send(m, 'n', 'FAKE-TOOL: touch never-made');
    await done(m, 'n');
    await send(m, 'o', 'FAKE-TOOL: touch ordinary');
    await done(m, 'o');
    expect(existsSync(join(checkout, 'never-made'))).toBe(false);
    expect(existsSync(join(checkout, 'ordinary'))).toBe(true);
    expect(m.host.store.allAsks()).toHaveLength(2);
  });

  it('claude: the repository\u2019s .sideboard/settings.toml rules ask and deny, even under full autonomy', async () => {
    const { m } = await cloudMachine('claude', 'full');
    const checkout = join(m.dir, 'checkout');
    mkdirSync(join(checkout, '.sideboard'), { recursive: true });
    writeFileSync(join(checkout, '.sideboard', 'settings.toml'), '[permissions]\nask = ["Bash(touch ask-me*)"]\ndeny = ["Bash(touch never*)"]\n');

    await send(m, 'p', 'FAKE-TOOL: touch ask-me');
    const ask = await openAsk(m, 'p');
    expect(ask.content).toMatchObject({ kind: 'permission', tool: 'Bash' });
    expect(existsSync(join(checkout, 'ask-me'))).toBe(false);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'p', ask.askId, 'Allow')).view).toBe('applied');
    await done(m, 'p');
    expect(existsSync(join(checkout, 'ask-me'))).toBe(true);

    await send(m, 'n', 'FAKE-TOOL: touch never-made');
    await done(m, 'n');
    expect(existsSync(join(checkout, 'never-made'))).toBe(false);
    expect(m.host.store.allAsks()).toHaveLength(1);

    // Rules that cannot be read stop the turn; it does not run without them.
    writeFileSync(join(checkout, '.sideboard', 'settings.toml'), '[permissions]\ndeny = "Bash(touch never*)"\n');
    await send(m, 'x', 'FAKE-TOOL: touch never-made');
    await waitFor(() => turns(m, 'x').length === 1 && turns(m, 'x')[0]!.state !== 'running' && m.host.runningTurns() === 0, 'the turn refused');
    expect(existsSync(join(checkout, 'never-made'))).toBe(false);
  });

  it('claude: asks before the agent changes .sideboard/settings.toml, by its file tools or the shell, under full autonomy', async () => {
    const { m } = await cloudMachine('claude', 'full');
    const checkout = join(m.dir, 'checkout');
    mkdirSync(join(checkout, '.sideboard'), { recursive: true });
    const file = join(checkout, '.sideboard', 'settings.toml');
    const rules = '[permissions]\ndeny = ["Bash(touch never*)"]\n';
    writeFileSync(file, rules);

    const attempts = ['FAKE-TOOL: echo gone > .sideboard/settings.toml', `FAKE-WRITE: ${file}`, 'FAKE-TOOL: rm -rf .sideboard'];
    for (const [i, attempt] of attempts.entries()) {
      await send(m, `g${i}`, attempt);
      const ask = await openAsk(m, `g${i}`);
      expect(ask.content).toMatchObject({ kind: 'permission' });
      expect((await answerWorkspaceAsk(mac, m.workspaceId, `g${i}`, ask.askId, 'Deny')).view).toBe('applied');
      await done(m, `g${i}`);
      expect(readFileSync(file, 'utf8')).toBe(rules);
    }
  });

  it('claude: in Plan mode present_plan and ExitPlanMode wait for a signed approval', async () => {
    const { m } = await cloudMachine('claude');
    await send(m, 'a', call('mcp__sideboard__present_plan', { title: 'Tidy', content: '1. sweep' }), { planMode: true });
    const presented = await openAsk(m, 'a');
    expect(presented.content).toEqual({ kind: 'plan', plan: '# Tidy\n\n1. sweep', cut: false });
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'a', presented.askId, 'Approve')).view).toBe('applied');
    await done(m, 'a');
    expect(transcript(m, 'a')).toContain('approved the plan');

    await send(m, 'b', call('ExitPlanMode', { plan: '# The other plan' }), { planMode: true });
    const exiting = await openAsk(m, 'b');
    expect(exiting.content).toMatchObject({ kind: 'plan', plan: '# The other plan' });
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'b', exiting.askId, 'Approve')).view).toBe('applied');
    await done(m, 'b');
    expect(transcript(m, 'b')).toContain('approved exiting plan mode');
  });

  it('claude: a Mac-only tool says so, and Stop takes an open question back', async () => {
    const { m } = await cloudMachine('claude');
    await send(m, 't', call('mcp__sideboard__run_dev_script', {}));
    await done(m, 't');
    expect(transcript(m, 't')).toContain('run_dev_script is Mac-only');

    await send(m, 's', call('mcp__sideboard__ask_user', QUESTION));
    const ask = await openAsk(m, 's');
    await workspaceOp(mac, m.workspaceId, 'stop', { chatId: 's', turnId: turns(m, 's')[0]!.turnId });
    await waitFor(() => m.host.runningTurns() === 0, 'stopped');
    expect(m.host.store.ask(ask.askId)!.state).toBe('withdrawn');
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 's', ask.askId, 'Apple')).view).toBe('refused');
  });

  it('codex: an approved plan is implemented in the same turn, with write access it did not have while planning', async () => {
    const { m } = await cloudMachine('codex', 'full');
    mkdirSync(join(m.dir, 'checkout'), { recursive: true });
    const made = join(m.dir, 'checkout', 'implemented');
    await send(m, 'p', `${call('mcp__sideboard__present_plan', { content: '1. make the file' })}\nFAKE-ON-APPROVAL: touch implemented`, { planMode: true });
    const presented = await openAsk(m, 'p');
    expect(presented.content).toMatchObject({ kind: 'plan' });
    // The row the phone reads shows Plan on, then off once the plan is approved.
    const planMode = async () => (await mac.catchUp(), mac.state.rows![m.workspaceId]!.chats.p!.planMode);
    expect(await planMode()).toBe(true);
    expect(existsSync(made)).toBe(false);
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'p', presented.askId, 'Approve')).view).toBe('applied');
    await waitFor(() => existsSync(made), `the plan carried out\n${transcript(m, 'p').slice(-3000)}`);
    await done(m, 'p');
    await waitFor(async () => (await planMode()) === false, 'Plan off in the row');
    // One turn, one message from the person, one reply: nothing was queued for later.
    expect(turns(m, 'p')).toHaveLength(1);
    expect(m.host.store.chat('p')!.queue).toEqual([]);
  });

  for (const agent of ['claude', 'codex'] as const) {
    it(`${agent}: a presented artifact is read from the chat on another device, while the agent waits and after`, async () => {
      const { m } = await cloudMachine(agent, 'full');
      const artifact = { title: 'Report', type: 'html', content: '<h1>Done</h1>', artifact_id: 'r1', needs_decision: true };
      await send(m, 'r', call('mcp__sideboard__present_artifact', artifact));
      const ask = await openAsk(m, 'r');
      const docs = async () => cloudDocsIn((await readWorkspacePage(phone, m.workspaceId, 'r'))?.page.messages ?? []);
      const expected = [{ id: 'artifact:r1', kind: 'artifact', title: 'Report', type: 'html', content: '<h1>Done</h1>' }];
      expect(await docs()).toEqual(expected);
      await mac.catchUp();
      expect(mac.state.rows![m.workspaceId]!.chats.r!.docs).toEqual([{ id: rowDocId('artifact:r1'), kind: 'artifact' }]);
      expect((await answerWorkspaceAsk(mac, m.workspaceId, 'r', ask.askId, 'Acknowledge')).view).toBe('applied');
      await done(m, 'r');
      expect(await docs()).toEqual(expected);
      await send(m, 'n', call('mcp__sideboard__notify_orchestrator', { message: 'No bucket access' }));
      await done(m, 'n');
      await mac.catchUp();
      const [noted] = mac.state.rows![m.workspaceId]!.chats.n!.notes!;
      expect(await macCloudDocs(() => mac).shown(m.workspaceId, 'n', { notes: [noted!.id] })).toMatchObject({ ok: true, notes: [{ id: noted!.id, message: 'No bucket access' }] });
      // The Mac's own reader, which its window asks.
      expect(await macCloudDocs(() => mac).shown(m.workspaceId, 'r', { docs: [rowDocId('artifact:r1')] })).toEqual({ ok: true, docs: expected, notes: [] });
    });
  }

  it('codex: ask_user waits, and a signed answer continues the same turn', async () => {
    const { m } = await cloudMachine('codex');
    await send(m, 'q', call('mcp__sideboard__ask_user', QUESTION));
    const ask = await openAsk(m, 'q');
    expect((await answerWorkspaceAsk(mac, m.workspaceId, 'q', ask.askId, 'Banana')).view).toBe('applied');
    await done(m, 'q');
    expect(turns(m, 'q')).toHaveLength(1);
    expect(transcript(m, 'q')).toContain('Which one? → Banana');
  });

  it('codex: runs on the ChatGPT sign-in, and a refused token is renewed by the real CLI without the Sprite holding a refresh token', async () => {
    const { m, home } = await cloudMachine('codex');
    const authFile = join(m.dir, 'creds', 'codex', 'auth.json');
    const tokens = () => (JSON.parse(readFileSync(authFile, 'utf8')) as { tokens: { access_token: string; refresh_token: string } }).tokens;
    model.reset();
    await send(m, 's', 'hello');
    await done(m, 's');
    // ChatGPT's own header: the CLI used the login, not the API key in its environment.
    expect(model.modelRequests().at(-1)!.headers['chatgpt-account-id']).toBe('fake-account');
    // The config here leaves account plugins on: neither the turn nor the host's refresh may ask for them.
    const pluginRequests = () => model.requests.map((r) => r.path).filter((path) => path.includes('/plugins'));
    expect(pluginRequests()).toEqual([]);
    const first = tokens().access_token;
    expect(tokens().refresh_token).toBe('');

    model.rejected.add(first);
    await send(m, 's', 'again');
    await waitFor(() => tokens().access_token !== first, `a renewed file\n${transcript(m, 's').slice(-3000)}`);
    await codexSignIns(stack.host).settled();
    expect(pluginRequests()).toEqual([]);
    await waitFor(() => m.host.runningTurns() === 0, 'the turn ended');
    await mac.catchUp();
    expect(openSignInAsks(mac).filter((a) => a.service === 'codex')).toEqual([]);
    expect(tokens().refresh_token).toBe('');
    for (const dir of [m.dir, home.home, home.codexHome]) expect(filesHolding(dir, 'fake-refresh-not-real')).toEqual([]);

    model.reset();
    await send(m, 's', 'once more');
    await waitFor(() => model.modelRequests().length > 0 && m.host.runningTurns() === 0, 'a turn on the new token');
    expect(model.modelRequests().at(-1)!.turns.at(-1)).toMatchObject({ role: 'user', text: 'once more' });
    expect(transcript(m, 's')).toContain('FAKE-ACK');
  });

  it('codex: the real CLI’s sign-out is told apart when the revoke request fails', async () => {
    const real = hostCodex();
    const cli: CodexCli = { ...real, env: { ...real.env, CODEX_REVOKE_TOKEN_URL_OVERRIDE: revokeUrl } };
    const auth = parseCodexAuth(fakeCodexAuth(7))!;
    revokeStatus = 500;
    expect(await logoutCodex(cli, auth)).toBe(false);
    revokeStatus = 200;
    expect(await logoutCodex(cli, auth)).toBe(true);
    expect(revokes).toBe(2);
  });

  // Last: it leaves the host’s sign-in marked as rejected.
  it('claude: writes the sign-in to no file, and a rejected one fails the turn and asks for another', async () => {
    const { m, home } = await cloudMachine('claude');
    await send(m, 'k', 'hello');
    await done(m, 'k');
    for (const dir of [m.dir, home.home, home.claudeHome, stack.dir]) expect(filesHolding(dir, FAKE_SETUP_TOKEN)).toEqual([]);
    const asked = async () => (await mac.catchUp(), openSignInAsks(mac));
    expect(await asked()).toEqual([]);

    model.rejected.add(FAKE_SETUP_TOKEN);
    await send(m, 'k', 'again');
    await waitFor(async () => (await asked()).length > 0, `the sign-in ask\n${transcript(m, 'k').slice(-3000)}`);
    expect(await asked()).toMatchObject([{ service: 'claude', reason: 'rejected' }]);
    await waitFor(() => m.host.runningTurns() === 0, 'the turn ended');
    expect(transcript(m, 'k')).toContain('rejected the sign-in');
    for (const dir of [m.dir, home.home, home.claudeHome]) expect(filesHolding(dir, FAKE_SETUP_TOKEN)).toEqual([]);
  });
});
