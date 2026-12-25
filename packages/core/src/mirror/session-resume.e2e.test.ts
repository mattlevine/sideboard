import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSessionSeed } from '../composer/context-compact.js';
import type { ThreadMessage } from '../types/thread.js';
import { resumeNoteMessage, runWithResumeFallback, sessionIdFromOutput } from './resume-fallback.js';
import { CLAUDE_CODE_RESUME_PEER, CODEX_RESUME_PEER, RESUME_CLAUDE_VERSIONS, RESUME_CODEX_VERSIONS } from './resume-versions.js';
import { adoptSession, compareSessions, pushSession } from './session-adopt.js';
import { sessionAcceptOptions } from './session-accept.js';
import { type MirrorHarness } from './session-files.js';
import { startFakeModelServer, type FakeModelServer } from './testing/fake-model-server.js';
import { cliRunner, locateInstalls, makeMachine, replyText, sideOf, turnFor, type Installs, type Machine } from './testing/resume-rig.js';

/**
 * Session resume across machines, with the real CLIs against the fake model
 * server (docs/system/self-hosted-cloud.md §25.2, slice F15): a session
 * written in one folder is installed into another through the append-only
 * receiver, resumed there on the other version, and sent back. Needs the CLIs:
 * `scripts/install-resume-clis.sh`, then RESUME_CLIS_DIR=<its folder>.
 * Without them the suite is skipped; with CI=true and REQUIRE_RESUME_TEST=1
 * a missing install fails it.
 */

const { installs, problem, mustRun } = locateInstalls();

it.skipIf(!mustRun || installs !== null)('the resume test is required here and the CLIs are installed', () => {
  throw new Error(`${problem}`);
});

if (installs === null && !mustRun) {
  // eslint-disable-next-line no-console
  console.warn(`session-resume e2e skipped: ${problem}`);
}

const SECRET = 'Remember: the secret word is pelican. Reply OK.';
const ASK = 'What is the secret word?';

const HARNESSES: Array<{ harness: MirrorHarness; pin: string; peer: string }> = [
  { harness: 'claude', pin: RESUME_CLAUDE_VERSIONS[0], peer: CLAUDE_CODE_RESUME_PEER },
  { harness: 'codex', pin: RESUME_CODEX_VERSIONS[0], peer: CODEX_RESUME_PEER },
];

describe.skipIf(installs === null)('session resume across paths and versions (real CLIs, fake model server)', () => {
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

  /** One turn on `m` with the CLI of `version`; returns the session it is in and what it said. */
  async function turn(harness: MirrorHarness, version: string, m: Machine, prompt: string, sessionId: string | null = null) {
    server.reset();
    const run = await cliRunner(cli, harness, version)(turnFor({ harness, machine: m, serverUrl: server.url, prompt, sessionId }));
    expect(run.exitCode, `${harness} ${version}: ${run.stderr.slice(-400)}`).toBe(0);
    return { run, sessionId: sessionIdFromOutput(harness, run.stdout)!, reply: replyText(harness, run.stdout), requests: server.modelRequests() };
  }

  /** The last request to the model is the one the CLI made for the turn just run. */
  const lastRequest = () => server.modelRequests().at(-1)!;

  for (const { harness, pin, peer } of HARNESSES) {
    for (const [writer, resumer] of [[pin, peer], [peer, pin]] as const) {
      it(`${harness}: written on ${writer} in one folder, resumed on ${resumer} in another, and back`, { timeout: 240_000 }, async () => {
        const a = await machine(`a-${harness}-${writer}`);
        const b = await machine(`b-${harness}-${resumer}`);

        const first = await turn(harness, writer, a, SECRET);
        const id = first.sessionId;
        expect(id).toMatch(/^[0-9a-f-]{36}$/);

        // Mac to the cloud: B has nothing, so the session is installed.
        const sideA = await sideOf(harness, a, id);
        expect(sideA.files.length).toBeGreaterThan(0);
        const bRoot = (await sideOf(harness, b, id)).root;
        if (harness === 'claude') expect(bRoot).not.toBe(sideA.root); // a different folder, so a different encoded name
        const pushed = await pushSession(sideA, bRoot, sessionAcceptOptions(harness, id));
        expect(pushed.refused).toEqual([]);
        expect(await compareSessions(sideA, await sideOf(harness, b, id))).toBe('same');

        // Resumed on the other version, in the other folder: the earlier turn is in the request.
        const second = await turn(harness, resumer, b, ASK, id);
        expect(second.sessionId).toBe(id);
        expect(second.reply).toContain('the secret word is pelican');
        expect(lastRequest().turns.filter((t) => t.role === 'user').map((t) => t.text)).toEqual([SECRET, ASK]);
        // `--cd`: Codex works where it now is. The history still says where it was; the newest environment note says where it is.
        if (harness === 'codex') expect([...lastRequest().raw.matchAll(/<cwd>(.*?)<\/cwd>/g)].map((m) => m[1]).at(-1)).toBe(b.cwd);

        // A copy of the Mac's file with one earlier byte changed, and more after it, is refused: the cloud's file is not rewritten.
        const forgedRoot = await mkdtemp(join(a.home, 'forged-'));
        const mainPath = sideA.files[0]!.path;
        await mkdir(dirname(join(forgedRoot, mainPath)), { recursive: true });
        const bytes = Buffer.from(await readFile(join(sideA.root, mainPath)));
        bytes[bytes.indexOf('pelican')] = 'P'.charCodeAt(0);
        await writeFile(join(forgedRoot, mainPath), Buffer.concat([bytes, Buffer.from('{"type":"user","message":"invented"}\n')]));
        const beforeB = await readFile(join(bRoot, mainPath));
        const forged = await pushSession({ root: forgedRoot, files: [{ path: mainPath, size: bytes.length + 40 }] }, bRoot, sessionAcceptOptions(harness, id));
        expect(forged.refused.map((r) => r.reason)).toEqual(['changed prefix']);
        expect(await readFile(join(bRoot, mainPath))).toEqual(beforeB);

        // The cloud's turn goes back as an append, and resumes where it started.
        const sideB = await sideOf(harness, b, id);
        expect(await compareSessions(sideA, sideB)).toBe('b-ahead');
        const adopted = await adoptSession({ incoming: sideB, local: sideA, incomingLeads: false, asideDir: `${a.home}/aside`, accept: sessionAcceptOptions(harness, id) });
        expect(adopted).toMatchObject({ outcome: 'fast-forwarded', refused: [] });
        const third = await turn(harness, writer, a, 'What is the secret word, once more?', id);
        expect(third.sessionId).toBe(id);
        expect(third.reply).toContain('the secret word is pelican');
        expect(lastRequest().turns.filter((t) => t.role === 'user').map((t) => t.text)).toEqual([SECRET, ASK, 'What is the secret word, once more?']);
      });
    }

    it(`${harness}: both sides ran a turn from the same point, so the sessions are kept apart and never merged`, { timeout: 240_000 }, async () => {
      const a = await machine(`a-div-${harness}`);
      const b = await machine(`b-div-${harness}`);
      const { sessionId: id } = await turn(harness, pin, a, SECRET);
      const accept = sessionAcceptOptions(harness, id);
      await pushSession(await sideOf(harness, a, id), (await sideOf(harness, b, id)).root, accept);

      await turn(harness, pin, a, 'FAKE-SAY: said on the Mac', id);
      await turn(harness, peer, b, 'FAKE-SAY: said in the cloud', id);
      const [sideA, sideB] = [await sideOf(harness, a, id), await sideOf(harness, b, id)];
      expect(await compareSessions(sideA, sideB)).toBe('diverged');

      // The Mac leads and receives the cloud's copy: its own is untouched, the cloud's is kept aside.
      const before = await Promise.all(sideA.files.map((f) => readFile(`${sideA.root}/${f.path}`)));
      const aside = `${a.home}/aside-cloud`;
      const kept = await adoptSession({ incoming: sideB, local: sideA, incomingLeads: false, asideDir: aside, accept });
      expect(kept.outcome).toBe('kept-aside');
      const after = await Promise.all(sideA.files.map((f) => readFile(`${sideA.root}/${f.path}`)));
      expect(after.map(String)).toEqual(before.map(String));
      expect(String(before[0])).toContain('said on the Mac');
      expect(String(before[0])).not.toContain('said in the cloud');
      expect(String(await readFile(`${aside}/${sideB.files[0]!.path}`))).toContain('said in the cloud');

      // The cloud receives the Mac's copy and the Mac leads: its own is moved aside, the Mac's installed.
      const bAside = `${b.home}/aside-cloud-own`;
      const installed = await adoptSession({ incoming: sideA, local: sideB, incomingLeads: true, asideDir: bAside, accept });
      expect(installed.outcome).toBe('installed');
      const sideB2 = await sideOf(harness, b, id);
      expect(await compareSessions(sideA, sideB2)).toBe('same');
      const resumed = await turn(harness, peer, b, ASK, id);
      expect(resumed.reply).toContain('the secret word is pelican');
      const said = lastRequest().turns.map((t) => t.text).join('\n');
      expect(said).toContain('said on the Mac');
      expect(said).not.toContain('said in the cloud');
    });

    for (const version of [pin, peer]) {
      it(`${harness} ${version}: a resume that fails starts a new session from the chat's history, and says so`, { timeout: 120_000 }, async () => {
        const m = await machine(`fail-${harness}-${version}`);
        const history: ThreadMessage[] = [
          { role: 'user', text: SECRET, ts: '2026-12-24T10:00:00.000Z' },
          { role: 'agent', text: 'OK', ts: '2026-12-24T10:00:01.000Z' },
        ];
        server.reset();
        const outcome = await runWithResumeFallback({
          harness,
          sessionId: '11111111-2222-4333-8444-555555555555', // a session this machine never had
          history,
          runner: cliRunner(cli, harness, version),
          buildTurn: ({ sessionId, seed }) => turnFor({ harness, machine: m, serverUrl: server.url, prompt: ASK, sessionId, seed }),
        });
        expect(outcome.resumed).toBe(false);
        expect(outcome.run.exitCode).toBe(0);
        expect(outcome.sessionId).toMatch(/^[0-9a-f-]{36}$/);
        expect(outcome.sessionId).not.toBe('11111111-2222-4333-8444-555555555555');
        expect(outcome.note).toMatch(/could not resume/);
        // The fake server saw the seed, and answered from it.
        expect(lastRequest().raw).toContain(buildSessionSeed(history)!.split('\n')[0]!);
        expect(replyText(harness, outcome.run.stdout)).toContain('the secret word is pelican');
        // And the chat says so.
        const chat = [...history, resumeNoteMessage(outcome.note!)];
        expect(chat.at(-1)).toMatchObject({ role: 'agent', text: expect.stringContaining('started a new session from the chat') });
      });
    }
  }
});
