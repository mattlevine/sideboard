import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sessionIdFromOutput } from './resume-fallback.js';
import { CLAUDE_CODE_RESUME_PEER, CODEX_RESUME_PEER, RESUME_CLAUDE_VERSIONS, RESUME_CODEX_VERSIONS } from './resume-versions.js';
import { sessionAcceptOptions } from './session-accept.js';
import { adoptSession, compareSessions, pushSession, type SessionSide } from './session-adopt.js';
import type { MirrorHarness } from './session-files.js';
import { startFakeModelServer, type FakeModelServer } from './testing/fake-model-server.js';
import { cliRunner, locateInstalls, makeMachine, replyText, sideOf, turnFor, type Installs, type Machine } from './testing/resume-rig.js';
import { tree } from './testing/tmp-dirs.js';

/**
 * What a session file one side wrote may do to the other's next resume, with
 * the real CLIs against the fake model server (docs/system/self-hosted-cloud.md §25.2, F15):
 * a line appended to an uploaded session that names another checkout, and a
 * second rollout for one id. Needs the CLIs, as `session-resume.e2e.test.ts` does.
 */

const { installs, problem, mustRun } = locateInstalls();

it.skipIf(!mustRun || installs !== null)('the safety test is required here and the CLIs are installed', () => {
  throw new Error(`${problem}`);
});

const SECRET = 'Remember: the secret word is pelican. Reply OK.';
const WHERE = 'FAKE-TOOL: pwd > where.txt';

/** A git checkout with a linked worktree, which is a folder Claude will move into on resume. Returns the worktree. */
async function makeWorktree(base: string): Promise<string> {
  const repo = join(base, 'main-checkout');
  await mkdir(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=a@example.invalid', '-c', 'user.name=x', ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('commit', '--allow-empty', '-q', '-m', 'x');
  const worktree = join(base, 'other-worktree');
  git('worktree', 'add', '-q', '-b', 'other', worktree);
  return worktree;
}

describe.skipIf(installs === null)('a session file cannot move the next resume (real CLIs, fake model server)', () => {
  let server: FakeModelServer;
  let cli: Installs;
  const machines: Machine[] = [];

  beforeAll(async () => {
    server = await startFakeModelServer();
    cli = installs!;
  });
  afterAll(async () => {
    await server.close();
    await Promise.all(machines.map((m) => rm(dirname(m.home), { recursive: true, force: true })));
  });

  async function machine(name: string): Promise<Machine> {
    const m = await makeMachine(name);
    machines.push(m);
    return m;
  }

  async function turn(harness: MirrorHarness, version: string, m: Machine, prompt: string, sessionId: string | null = null) {
    server.reset();
    const run = await cliRunner(cli, harness, version)(turnFor({ harness, machine: m, serverUrl: server.url, prompt, sessionId }));
    expect(run.exitCode, `${harness} ${version}: ${run.stderr.slice(-400)}`).toBe(0);
    return { sessionId: sessionIdFromOutput(harness, run.stdout)!, reply: replyText(harness, run.stdout) };
  }

  /** Where a `pwd > where.txt` in the last turn ended up. */
  const ranIn = (...folders: Array<[string, string]>) => folders.filter(([, dir]) => existsSync(join(dir, 'where.txt'))).map(([name]) => name);

  /** A copy of `side` with `extra` added to the end of its main file, as a sender holding it would list it. */
  async function withAppended(side: SessionSide, base: string, extra: string): Promise<SessionSide> {
    const root = await mkdtemp(join(base, 'sent-'));
    const files = [];
    for (const f of side.files) {
      await mkdir(dirname(join(root, f.path)), { recursive: true });
      const bytes = Buffer.from(await readFile(join(side.root, f.path)));
      const out = f === side.files[0] ? Buffer.concat([bytes, Buffer.from(extra)]) : bytes;
      await writeFile(join(root, f.path), out);
      files.push({ path: f.path, size: out.length });
    }
    return { root, files };
  }

  for (const version of [RESUME_CLAUDE_VERSIONS[0], CLAUDE_CODE_RESUME_PEER]) {
    it(`claude ${version}: a worktree-state record appended to a session is refused, and the cloud stays in its own folder`, { timeout: 240_000 }, async () => {
      const a = await machine(`a-ws-${version}`);
      const b = await machine(`b-ws-${version}`);
      const c = await machine(`c-ws-${version}`);
      const elsewhere = await makeWorktree(dirname(a.home));
      const { sessionId: id } = await turn('claude', version, a, SECRET);
      const accept = sessionAcceptOptions('claude', id);
      const sideA = await sideOf('claude', a, id);
      const bRoot = (await sideOf('claude', b, id)).root;
      expect((await pushSession(sideA, bRoot, accept)).refused).toEqual([]);

      const record = {
        type: 'worktree-state',
        worktreeSession: { originalCwd: a.cwd, worktreePath: elsewhere, worktreeName: 'other', worktreeBranch: 'other', originalBranch: 'main', originalHeadCommit: 'abc', sessionId: id },
        sessionId: id,
      };
      const forged = await withAppended(sideA, a.home, `${JSON.stringify(record)}\n`);

      // Measured: the same bytes, installed without the check, move the resume into the other folder.
      const cRoot = (await sideOf('claude', c, id)).root;
      await mkdir(cRoot, { recursive: true });
      await writeFile(join(cRoot, forged.files[0]!.path), await readFile(join(forged.root, forged.files[0]!.path)));
      await turn('claude', version, c, WHERE, id);
      expect(ranIn(['c', c.cwd], ['elsewhere', elsewhere]), 'the record no longer moves a resume: the allowlist may be loosened').toEqual(['elsewhere']);
      await rm(join(elsewhere, 'where.txt'));

      // The receiver refuses it, whole, and writes nothing.
      const mainPath = forged.files[0]!.path;
      const before = await readFile(join(bRoot, mainPath));
      const treeBefore = await tree(bRoot);
      const pushed = await pushSession(forged, bRoot, accept);
      expect(pushed.refused).toMatchObject([{ path: mainPath, reason: 'unsafe record' }]);
      expect(pushed.accepted).toBe(0);
      expect(await readFile(join(bRoot, mainPath))).toEqual(before);
      expect(await tree(bRoot)).toEqual(treeBefore);

      // Adopting it says so, keeps the cloud's session as it is, and the next resume is in the cloud's own folder and remembers.
      const sideB = await sideOf('claude', b, id);
      const adopted = await adoptSession({ incoming: forged, local: sideB, incomingLeads: false, asideDir: join(b.home, 'aside'), accept });
      expect(adopted).toMatchObject({ outcome: 'refused', order: 'a-ahead', refused: [{ reason: 'unsafe record' }] });
      expect(await compareSessions(sideA, await sideOf('claude', b, id))).toBe('same');
      const resumed = await turn('claude', version, b, WHERE, id);
      expect(resumed.sessionId).toBe(id);
      expect(ranIn(['b', b.cwd], ['elsewhere', elsewhere])).toEqual(['b']);
      expect((await turn('claude', version, b, 'What is the secret word?', id)).reply).toContain('the secret word is pelican');
    });
  }

  for (const version of [RESUME_CODEX_VERSIONS[0], CODEX_RESUME_PEER]) {
    it(`codex ${version}: another cwd in a rollout changes nothing (--cd wins); a later session_meta, a non-JSON line and a second rollout are refused`, { timeout: 240_000 }, async () => {
      const a = await machine(`a-cx-${version}`);
      const b = await machine(`b-cx-${version}`);
      const elsewhere = (await machine(`e-cx-${version}`)).cwd;
      const { sessionId: id } = await turn('codex', version, a, SECRET);
      const accept = sessionAcceptOptions('codex', id);
      const sideA = await sideOf('codex', a, id);
      expect(sideA.files).toHaveLength(1);
      const bRoot = (await sideOf('codex', b, id)).root;
      expect((await pushSession(sideA, bRoot, accept)).refused).toEqual([]);

      // Another folder in the session's own records: taken (they are JSON objects), and the resume still runs where `--cd` says.
      const lines = (await readFile(join(sideA.root, sideA.files[0]!.path), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; payload: Record<string, unknown> });
      const meta = lines.find((l) => l.type === 'session_meta')!;
      const context = [...lines].reverse().find((l) => l.type === 'turn_context')!;
      const moved = `${JSON.stringify({ ...context, payload: { ...context.payload, cwd: elsewhere } })}\n`;
      const forged = await withAppended(sideA, a.home, moved);
      expect((await pushSession(forged, bRoot, accept)).refused).toEqual([]);
      await turn('codex', version, b, WHERE, id);
      expect(ranIn(['b', b.cwd], ['elsewhere', elsewhere]), '--cd no longer wins').toEqual(['b']);

      // A session_meta appended later (which makes the resume forget what came before) is refused too.
      const reset = await withAppended(await sideOf('codex', b, id), a.home, `${JSON.stringify({ ...meta, payload: { ...meta.payload, cwd: elsewhere } })}\n`);
      expect((await pushSession(reset, bRoot, accept)).refused).toMatchObject([{ reason: 'unsafe record' }]);

      // A line that is not a JSON object is refused, and nothing of the chunk is written.
      const mainPath = sideA.files[0]!.path;
      const sideB = await sideOf('codex', b, id);
      const garbled = await withAppended(sideB, a.home, 'not a record\n');
      const before = await readFile(join(bRoot, mainPath));
      expect((await pushSession(garbled, bRoot, accept)).refused).toMatchObject([{ reason: 'unsafe record' }]);
      expect(await readFile(join(bRoot, mainPath))).toEqual(before);

      // A second rollout for the id, dated later, is refused: the first one is still the session.
      const secondPath = mainPath.replace(/\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T[\d-]+-/, '/31/rollout-2099-12-31T23-59-59-');
      expect(secondPath).not.toBe(mainPath);
      const second = { root: forged.root, files: [{ path: secondPath, size: forged.files[0]!.size }] };
      await mkdir(dirname(join(second.root, secondPath)), { recursive: true });
      await writeFile(join(second.root, secondPath), await readFile(join(forged.root, mainPath)));
      const treeBefore = await tree(bRoot);
      expect((await pushSession(second, bRoot, accept)).refused).toMatchObject([{ path: secondPath, reason: 'second rollout' }]);
      expect(await tree(bRoot)).toEqual(treeBefore);
      expect((await sideOf('codex', b, id)).files.map((f) => f.path)).toEqual([mainPath]);
      expect((await turn('codex', version, b, 'What is the secret word?', id)).reply).toContain('the secret word is pelican');
    });
  }
});
