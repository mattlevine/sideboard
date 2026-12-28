import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isSafeRelativePath } from '../../mirror/append-only.js';
import { applyIncoming } from '../../mirror/apply.js';
import { receiveCommits, receiveSnapshot } from '../../mirror/bundle.js';
import { refusalAudit, type AuditFn } from '../../mirror/refusal-audit.js';
import { mgit } from '../../mirror/git.js';
import { inspectCheckout } from '../../mirror/inspect.js';
import { sessionAcceptOptions } from '../../mirror/session-accept.js';
import { pushSession } from '../../mirror/session-adopt.js';
import { isSessionPath, sessionRoot } from '../../mirror/session-files.js';
import { gitIdentity, writeGitIdentity } from '../git-identity.js';
import type { HandoffSession } from '../handoff-wire.js';
import type { MirrorFilesSet } from '../mirror-wire.js';

/**
 * The part of a takeover that writes the checkout and the sessions
 * (docs/system/self-hosted-cloud.md §25.3, F11). On a workspace machine it runs
 * as uid `agent` (apps/workspace/src/handoff-apply.ts), its job on stdin.
 */

export type ApplyJob = {
  checkoutDir: string;
  /** The agent's home: the sessions and the mirror store go under it. */
  home: string;
  files: MirrorFilesSet | null;
  sessions: HandoffSession[];
  /** The checkout was used before: what is its own is set aside first. */
  again?: boolean;
};

/**
 * `sessions`: the ids installed. One left out makes its chat go on from its
 * history; `refused` says which records did that, for the host's audit log.
 */
export type ApplyAnswer = { ok: boolean; error?: string; sessions: string[]; refused?: { event: string; data: Record<string, string | number | boolean> }[] };

async function applyFiles(job: ApplyJob, files: MirrorFilesSet, tmp: string): Promise<string | null> {
  const co = await inspectCheckout(job.checkoutDir);
  const storePath = join(job.home, '.sideboard', 'handoff.git');
  const snapshot = join(tmp, 'snapshot.bundle');
  writeFileSync(snapshot, Buffer.from(files.snapshot, 'base64'));
  if (job.again) {
    // Nothing of an earlier round is a base for this one, and nothing of it is lost: it stays in this checkout's stash.
    rmSync(storePath, { recursive: true, force: true });
    const who = ['-c', 'user.name=Sideboard', '-c', 'user.email=sideboard@localhost', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
    const run = (args: string[]) => mgit({ gitDir: '' }, [...who, ...args], { cwd: job.checkoutDir, reject: false });
    // A merge left unfinished there (kept for the person) stashes only once its files are staged, markers and all.
    if ((await run(['ls-files', '-u'])).stdout.trim()) await run(['add', '-A']);
    await run(['stash', 'push', '-q', '--include-untracked', '-m', 'sideboard: here before your Mac handed this over again']);
    // The operation itself is set aside, not finished: its work is in the stash.
    for (const op of ['merge', 'rebase', 'cherry-pick', 'revert']) await run([op, '--quit']);
  }
  if (files.commits) {
    const commits = join(tmp, 'commits.bundle');
    writeFileSync(commits, Buffer.from(files.commits, 'base64'));
    const got = await receiveCommits(co, commits);
    if (!got.ok) return `the unpushed commits did not arrive: ${got.detail ?? ''}`;
  }
  const received = await receiveSnapshot(co, { storePath, bundlePath: snapshot, header: files.header });
  if (!received.ok) return `the files did not arrive: ${received.detail}`;
  // A new clone with nothing of its own: it goes to the Mac's commit first, so the files land on what they were taken from.
  const { head, branch } = received.manifest;
  if (head) {
    const name = branch?.replace(/^refs\/heads\//, '');
    const to = name && !name.startsWith('-') ? ['-B', name, head] : ['--detach', head];
    const moved = await mgit({ gitDir: '' }, ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'checkout', '-q', '-f', ...to], { cwd: job.checkoutDir, reject: false });
    if (moved.exitCode !== 0) return `the Mac’s commit could not be checked out: ${moved.stderr.trim()}`;
  }
  const applied = await applyIncoming(job.checkoutDir, { storePath, hold: false, prefer: 'theirs', peer: 'mac' });
  if (applied.status === 'applied' || applied.status === 'up-to-date') return null;
  return `the files could not be applied (${applied.status}${applied.status === 'failed' ? `: ${applied.detail}` : ''})`;
}

/** Whether the whole session is now where the CLI resumes it from. */
async function installSession(job: ApplyJob, session: HandoffSession, staging: string, audit: AuditFn): Promise<boolean> {
  const { harness, sessionId } = session;
  const files: { path: string; size: number }[] = [];
  for (const file of session.files) {
    if (!isSafeRelativePath(file.path) || !isSessionPath(harness, sessionId, file.path)) return false;
    const bytes = Buffer.from(file.data, 'base64');
    mkdirSync(dirname(join(staging, file.path)), { recursive: true });
    writeFileSync(join(staging, file.path), bytes);
    files.push({ path: file.path, size: bytes.length });
  }
  const root = await sessionRoot(harness, join(job.home, harness === 'claude' ? '.claude' : '.codex'), job.checkoutDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // The Mac's copy replaces one an earlier round left here.
  if (job.again) for (const file of files) rmSync(join(root, file.path), { force: true });
  const pushed = await pushSession({ root: staging, files }, root, sessionAcceptOptions(harness, sessionId, refusalAudit(audit)));
  return pushed.refused.length === 0 && pushed.conflicts.length === 0;
}

export async function applyHandoff(job: ApplyJob): Promise<ApplyAnswer> {
  mkdirSync(join(job.home, '.sideboard'), { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(job.home, '.sideboard', 'in-'));
  try {
    const error = job.files ? await applyFiles(job, job.files, tmp) : null;
    if (error) return { ok: false, error: error.slice(0, 500), sessions: [] };
    if (job.files && !(await writeGitIdentity(job.checkoutDir, gitIdentity(job.files.identity)))) return { ok: false, error: 'your git name and email could not be set there', sessions: [] };
    const sessions: string[] = [];
    const refused: NonNullable<ApplyAnswer['refused']> = [];
    const audit: AuditFn = (event, data) => void refused.push({ event, data: data as Record<string, string | number | boolean> });
    for (const [i, session] of job.sessions.entries()) {
      if (await installSession(job, session, join(tmp, `s${i}`), audit).catch(() => false)) sessions.push(session.sessionId);
    }
    return { ok: true, sessions, ...(refused.length ? { refused: refused.slice(0, 20) } : {}) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The whole program: one job on stdin, one line of answer on stdout. */
export async function runHandoffApply(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const answer = await applyHandoff(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ApplyJob).catch(
    (err: unknown): ApplyAnswer => ({ ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 500), sessions: [] }),
  );
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
