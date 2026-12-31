import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { newOpId } from './client/client-outbox.js';
import { opFingerprint } from './op-envelope.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { RIG_HOME, RIG_PROJECT, rigBundle, rigFile, rigSys } from './testing/run-folder-rig.js';
import { standInSpawner } from './testing/stand-in-claude.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { PROMPT_RUN_OP, PROMPT_RUN_PRINCIPAL, promptRunEndOf, type PromptRunPayload } from './workspace/prompt-run-wire.js';
import { directRunFolder } from './workspace/run-folder.js';
import { parseRunReturn, runDigest, type RunBundle, type RunReturn } from './workspace/run-folder-wire.js';
import { DirectSpawner, type AgentSpawner } from './workspace/workspace-host.js';

/**
 * A run that brings its files (docs/system/cloud-automations-prompts.md): a
 * real relay, cloud host, workspace host and git. Root's mounts and users are
 * stood in (testing/run-folder-rig.ts); "claude" is a stand-in. All made-up.
 */

const NOTES = `${RIG_HOME}/notes/how-to.md`;
const SEEN = `${RIG_PROJECT}/data/seen.json`;
const COUNT = `${RIG_PROJECT}/count.sh`;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

function spawners() {
  const direct = new DirectSpawner();
  const stand = standInSpawner();
  const spawner: AgentSpawner = {
    spawn: (spec) => (spec.argv.includes('--mcp-config') ? stand.spawner.spawn(spec) : direct.spawn(spec)),
    killAll: () => direct.killAll(),
  };
  return { spawner, turns: stand.started };
}

describe('a run that brings its files', { timeout: 90_000 }, () => {
  let stack: CloudStack | undefined;
  let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;

  afterEach(async () => {
    await ws?.close();
    await stack?.close();
    ws = undefined;
    stack = undefined;
  });

  async function setup(opts: { sealed?: boolean; helper?: boolean } = {}) {
    stack = await startCloudStack();
    await approveAsOwner(stack);
    ws = await startWorkspaces(stack);
    const ends = new Map<string, Record<string, unknown>>();
    const intake = ws.workspaces as unknown as { journalEvents(conn: unknown, events: { kind: string; body: Record<string, unknown> }[]): void };
    const journalEvents = intake.journalEvents.bind(intake);
    intake.journalEvents = (conn, events) => {
      for (const e of events) if (e.kind === 'turn' && e.body.state !== 'running') ends.set(String(e.body.turnId), e.body);
      journalEvents(conn, events);
    };
    const agents = spawners();
    const m = await ws.machine({
      project: '/a',
      agent: 'claude',
      kind: 'automation',
      repo: 'owner/repo',
      clone: true,
      gitDir: 'git',
      spawner: agents.spawner,
      promptAutomation: { id: 'p1', macPath: RIG_PROJECT, sealed: opts.sealed === true },
      // A tracer that only marks the command line: what strace writes is put there by the test.
      ...(opts.helper === false ? {} : { runFolder: (dir: string) => directRunFolder({ ...rigSys(dir), tracer: (out) => ['/usr/bin/env', `SB_TRACE=${out}`] }) }),
    });
    const origin = join(m.dir, 'git', 'owner', 'repo.git');
    const checkout = join(m.dir, 'checkout');
    git(m.dir, 'init', '-q', '--bare', '-b', 'main', origin);
    git(m.dir, 'clone', '-q', origin, checkout);
    writeFileSync(join(checkout, 'readme.txt'), 'one\n');
    git(checkout, 'add', '-A');
    git(checkout, 'commit', '-qm', 'one');
    git(checkout, 'push', '-q', 'origin', 'HEAD:main');
    git(checkout, 'remote', 'set-head', 'origin', 'main');
    m.start();
    await until(() => m.host.connected, 5000, 'workspace connected');

    const ask = async (msg: (id: string) => Record<string, unknown>) => {
      const conn = stack!.host.router.control(m.machineId)!;
      const reply = await ws!.workspaces.ask(m.machineId, (id) => conn.send(msg(id) as never));
      return reply.body as Record<string, unknown>;
    };
    /** As the host will: the bundle in parts, then its digest. */
    const send = async (bundle: RunBundle) => {
      const text = JSON.stringify(bundle);
      const parts = [text.slice(0, 40), text.slice(40)];
      const conn = stack!.host.router.control(m.machineId)!;
      conn.send({ type: 'run-files', id: 'unanswered', run: bundle.run, part: 0, parts: 2, data: parts[0]! });
      const answer = await ask((id) => ({ type: 'run-files', id, run: bundle.run, part: 1, parts: 2, data: parts[1] }));
      return { answer, digest: runDigest(text) };
    };
    const fire = async (over: Partial<PromptRunPayload>) => {
      const payload: PromptRunPayload = { run: 'r1', chatId: 'run-1', title: 'Counts', text: '[Scheduled: Counts]\nCount them.', attachments: [], bundle: null, model: null, effort: null, fast: null, planMode: false, reset: true, ...over };
      const target = `workspace:${m.workspaceId}`;
      const fp = opFingerprint({ kind: PROMPT_RUN_OP, target, principal: PROMPT_RUN_PRINCIPAL, payload });
      return ws!.workspaces.forward(m.workspaceId, { opId: newOpId(), kind: PROMPT_RUN_OP, target, principal: PROMPT_RUN_PRINCIPAL, payload, fp }, { wake: false }) as Promise<{ state: string; outcome?: Record<string, unknown> }>;
    };
    const turn = async (n: number) => {
      await until(() => agents.turns.length === n, 30_000, `turn ${n}`);
      return agents.turns[n - 1]!;
    };
    const ended = async (n: number) => {
      await until(() => ends.size === n, 30_000, `end ${n}`);
      return [...ends.values()][n - 1]!;
    };
    const giveBack = async (bundle: RunBundle): Promise<RunReturn> => {
      const first = await ask((id) => ({ type: 'run-return', id, run: bundle.run, part: 0 }));
      expect(first).toMatchObject({ ok: true, parts: 1 });
      const got = parseRunReturn(first.data as string, bundle);
      expect(got).not.toBeNull();
      return got!;
    };
    /** Where this stand-in machine has a Mac path. */
    const at = (mac: string) => `${m.dir}${mac}`;
    const promptOf = async (stand: { wrote: Record<string, unknown>[] }) => {
      await until(() => stand.wrote.length > 0, 5000, 'the prompt');
      return JSON.stringify(stand.wrote[0]);
    };
    return { m, checkout, at, ask, send, fire, turn, ended, giveBack, promptOf, agents };
  }

  it('lays them out after the reset, starts the turn there, and gives back state and what was not found', async () => {
    const t = await setup();
    const bundle = rigBundle([rigFile(NOTES, 'be brief\n'), rigFile(SEEN, '[1]', 'state')], {}, 'r1');
    const { answer, digest } = await t.send(bundle);
    expect(answer).toEqual({ ok: true, bundle: digest });
    expect(await t.fire({ bundle: digest })).toMatchObject({ state: 'applied' });
    const stand = await t.turn(1);
    expect(stand.spec.cwd).toBe(t.at(RIG_PROJECT));
    expect(stand.spec.env.HOME).toBe(t.at(RIG_HOME));
    expect(stand.spec.argv.slice(0, 2)).toEqual(['/usr/bin/env', `SB_TRACE=${join(t.m.dir, 'run', 'trace', 'turn')}`]);
    expect(stand.spec.env.UV_USE_IO_URING).toBe('0');
    expect(stand.spec.argv.join('\n')).not.toContain('--disallowedTools');
    expect(await t.promptOf(stand)).toContain('read-only');
    expect(readFileSync(t.at(NOTES), 'utf8')).toBe('be brief\n');
    // The state file is in the checkout, and the reset before this run did not take it.
    expect(readFileSync(join(t.checkout, 'data', 'seen.json'), 'utf8')).toBe('[1]');
    writeFileSync(t.at(SEEN), '[1,2]');
    writeFileSync(join(t.m.dir, 'run', 'trace', 'turn'), `7 openat(AT_FDCWD<${t.at(RIG_PROJECT)}>, "${t.at(`${RIG_HOME}/notes/prices.csv`)}", O_RDONLY) = -1 ENOENT (No such file or directory)\n`);
    stand.finish();
    expect(promptRunEndOf(await t.ended(1))).toMatchObject({ run: 'r1', counted: true });
    const got = await t.giveBack(bundle);
    expect(got.state).toEqual([{ path: SEEN, role: 'state', mtimeMs: expect.any(Number), bytes: Buffer.from('[1,2]').toString('base64url') }]);
    expect(got.command).toBeNull();
    expect(got.missing).toEqual([`${RIG_HOME}/notes/prices.csv`]);

    // The next run: what the last one left in the checkout is gone, and its state is what it is sent.
    writeFileSync(join(t.checkout, 'planted.sh'), 'echo planted\n');
    const second = rigBundle([rigFile(SEEN, '[1,2]', 'state')], {}, 'r2');
    const sent = await t.send(second);
    expect(await t.fire({ run: 'r2', chatId: 'run-2', bundle: sent.digest })).toMatchObject({ state: 'applied' });
    const next = await t.turn(2);
    expect(existsSync(join(t.checkout, 'planted.sh'))).toBe(false);
    expect(existsSync(t.at(NOTES))).toBe(false);
    expect(readFileSync(join(t.checkout, 'data', 'seen.json'), 'utf8')).toBe('[1,2]');
    // The source files of the run before are not work of its own to keep.
    expect(git(t.checkout, 'stash', 'list')).not.toContain('seen.json');

    await next.tool('automation_cannot_run', { reason: 'a script is missing' });
    next.finish();
    expect(promptRunEndOf(await t.ended(2))).toMatchObject({ run: 'r2', counted: false });
    expect((await t.giveBack(second)).state).toBeNull();
  });

  it('runs the approved command first and tells the agent, and a sealed run gets no web tools or artifacts', async () => {
    const t = await setup({ sealed: true });
    const bundle = rigBundle([rigFile(COUNT, 'printf 2 > data/seen.json\necho "counted two"\n'), rigFile(SEEN, '1', 'state')], { command: { command: '/bin/sh count.sh', cwd: RIG_PROJECT, timeoutMinutes: 1 }, network: { mode: 'sealed', hosts: [] } });
    const { digest } = await t.send(bundle);
    await t.fire({ bundle: digest });
    const stand = await t.turn(1);
    const prompt = await t.promptOf(stand);
    expect(prompt).toContain('counted two');
    expect(prompt).toContain('do not run it again');
    const argv = stand.spec.argv.join(' ');
    expect(argv).toContain('--disallowedTools WebSearch --disallowedTools WebFetch');
    expect(await stand.tool('present_artifact', { title: 'x', type: 'html', content: '<p>x</p>' })).toMatchObject({ isError: true, text: expect.stringContaining('sealed') });
    stand.finish();
    await t.ended(1);
    const got = await t.giveBack(bundle);
    expect(got.command).toMatchObject({ counted: true, attempts: [{ status: 'exit0' }] });
    expect(got.state).toEqual([expect.objectContaining({ path: SEEN, bytes: Buffer.from('2').toString('base64url') })]);
  });

  it('gives the command and the agent of a sealed run the launch’s stand-ins, and no other token', async () => {
    const t = await setup({ sealed: true });
    const release = stack!.host.launchEnvProvider!;
    // As the host releases to a run whose approval names Vercel (host-prompt-automation-keys.ts), and one name it did not list.
    stack!.host.launchEnvProvider = async (machine, req, launchId) => {
      const out = await release(machine, req, launchId);
      if ('refused' in out || req.harness === 'setup') return out;
      return { ...out, env: { ...out.env, VERCEL_TOKEN: 'made-up-stand-in', SUPABASE_ACCESS_TOKEN: 'made-up-unlisted' }, connections: ['VERCEL_TOKEN'] };
    };
    const bundle = rigBundle([rigFile(COUNT, 'env\n')], { command: { command: '/bin/sh count.sh', cwd: RIG_PROJECT, timeoutMinutes: 1 }, network: { mode: 'sealed', hosts: [] } });
    const { digest } = await t.send(bundle);
    await t.fire({ bundle: digest });
    const stand = await t.turn(1);
    const prompt = await t.promptOf(stand);
    expect(prompt).toContain('VERCEL_TOKEN=made-up-stand-in');
    expect(prompt).not.toContain('made-up-unlisted');
    expect(stand.spec.env.VERCEL_TOKEN).toBe('made-up-stand-in');
    expect(stand.spec.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(stand.spec.argv.join(' ')).toContain('--disallowedTools WebSearch');
    // The egress proxy is told which sign-in the run's model calls must carry, by its hash.
    const noted = readFileSync(join(t.m.dir, 'sign-ins'), 'utf8').trim().split('\n');
    expect(noted).toContain(createHash('sha256').update(stand.spec.env.CLAUDE_CODE_OAUTH_TOKEN!).digest('hex'));
    stand.finish();
    await t.ended(1);
  });

  it('refuses a run whose seal is not this machine’s', async () => {
    const t = await setup();
    const { digest } = await t.send(rigBundle([], { network: { mode: 'sealed', hosts: [] } }));
    await t.fire({ bundle: digest });
    expect(promptRunEndOf(await t.ended(1))).toMatchObject({ run: 'r1', counted: false, reason: expect.stringContaining('could not be laid out') });
    expect(t.agents.turns).toHaveLength(0);
  });

  it('takes only the files of the run that names them', async () => {
    const t = await setup();
    const { digest } = await t.send(rigBundle([], {}, 'r9'));
    expect(await t.fire({ run: 'r1', bundle: digest })).toMatchObject({ state: 'refused', outcome: { reason: expect.stringContaining('cannot take a run’s files') } });
    expect(await t.ask((id) => ({ type: 'run-files', id, run: 'r1', part: 0, parts: 1, data: '{"v":2}' }))).toMatchObject({ ok: false });
    expect(await t.ask((id) => ({ type: 'run-return', id, run: 'r1', part: 0 }))).toMatchObject({ ok: false });
  });

  it('takes no files where there is no helper to lay them', async () => {
    const t = await setup({ helper: false });
    const { answer, digest } = await t.send(rigBundle([]));
    expect(answer).toMatchObject({ ok: false, error: expect.stringContaining('cannot take a run’s files') });
    expect(await t.fire({ bundle: digest })).toMatchObject({ state: 'refused' });
  });
});
