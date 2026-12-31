import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createBundles } from '../../mirror/bundle.js';
import { inspectCheckout } from '../../mirror/inspect.js';
import { listSessionFiles, sessionRoot } from '../../mirror/session-files.js';
import { takeSnapshot } from '../../mirror/snapshot.js';
import type { HandoffSession, ReturnedEnvFile } from '../handoff-wire.js';
import { exportEnv } from './handback-env-export.js';
import type { MirrorFilesSet } from '../mirror-wire.js';

/**
 * The part of a handback that reads the checkout and the sessions
 * (docs/system/self-hosted-cloud.md §25.3, F11). On a workspace machine it runs
 * as uid `agent` (apps/workspace/src/handback-export.ts), its job on stdin.
 */

export type ExportJob = {
  checkoutDir: string;
  /** No repository there (§26.6): only the sessions are read. */
  noCheckout?: true;
  /** The agent's home: where the CLIs keep sessions, and the mirror store. */
  home: string;
  /** A run's home and start folder, tried first for a session (run-folder.ts). */
  sessionsAt?: { home: string; cwd: string };
  /** The Mac's commit the takeover started from: it has everything up to there. */
  have: string | null;
  sessions: { harness: 'claude' | 'codex'; sessionId: string }[];
  /** The env files delivered there, path to SHA-256. */
  delivered: Record<string, string>;
};

export type ExportAnswer = { ok: boolean; error?: string; files: MirrorFilesSet | null; sessions: HandoffSession[]; env?: ReturnedEnvFile[]; envError?: string };

async function exportFiles(job: ExportJob, tmp: string): Promise<MirrorFilesSet> {
  const co = await inspectCheckout(job.checkoutDir);
  // The store the takeover applied from, so the objects the two sides share are in it.
  const storePath = join(job.home, '.sideboard', 'handoff.git');
  const taken = await takeSnapshot(co, { storePath });
  if (!taken.ok) throw new Error(taken.reason === 'too-large' ? 'the files there are too large to bring back' : 'the files there could not be read');
  // Not the remotes: this side may have pushed what the Mac has never fetched.
  const bundle = await createBundles(co, taken.snapshot, { storePath, outDir: tmp, acked: null, ...(job.have ? { have: [job.have] } : {}) });
  return {
    header: bundle.header,
    snapshot: readFileSync(bundle.snapshotBundle).toString('base64'),
    commits: bundle.commitBundle ? readFileSync(bundle.commitBundle).toString('base64') : null,
  };
}

async function exportSession(job: ExportJob, { harness, sessionId }: ExportJob['sessions'][number]): Promise<HandoffSession | null> {
  for (const at of [job.sessionsAt, { home: job.home, cwd: job.checkoutDir }]) {
    if (!at) continue;
    const home = join(at.home, harness === 'claude' ? '.claude' : '.codex');
    const root = await sessionRoot(harness, home, at.cwd);
    const files = await listSessionFiles(harness, home, at.cwd, sessionId);
    if (files.length > 0) return { harness, sessionId, files: files.map((f) => ({ path: f.path, data: readFileSync(join(root, f.path)).toString('base64') })) };
  }
  return null;
}

export async function exportHandback(job: ExportJob): Promise<ExportAnswer> {
  mkdirSync(join(job.home, '.sideboard'), { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(join(job.home, '.sideboard', 'out-'));
  try {
    const files = job.noCheckout ? null : await exportFiles(job, tmp);
    const sessions: HandoffSession[] = [];
    for (const wanted of job.sessions) {
      // One that cannot be read leaves its chat to go on from its history.
      const session = await exportSession(job, wanted).catch(() => null);
      if (session) sessions.push(session);
    }
    // Env files that cannot be read are said, never left out quietly: what changed in them stays in the cloud copy.
    const env = await (job.noCheckout ? Promise.resolve([]) : exportEnv(job.checkoutDir, job.delivered)).then((files) => ({ files }), (err: unknown) => ({ files: [], error: (err instanceof Error ? err.message : String(err)).slice(0, 200) }));
    return { ok: true, files, sessions, env: env.files, ...('error' in env ? { envError: env.error } : {}) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The whole program: one job on stdin, one line of answer on stdout. */
export async function runHandbackExport(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const answer = await exportHandback(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ExportJob).catch(
    (err: unknown): ExportAnswer => ({ ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 500), files: null, sessions: [] }),
  );
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
