/**
 * The root helper the workspace host calls through one sudo rule
 * (wire.ts RUN_FOLDER_COMMAND): one job on stdin, one line of answer on stdout.
 * SIGTERM ends a command it is running.
 */
import { runCommand } from './run-folder-command.js';
import { bundleOf, clearRun, collectRun, layRun, mountRun, placeOf, type CollectedRun, type RunJob, type RunPlace } from './run-folder-root.js';
import { realRunSys, type RunSys } from './run-folder-sys.js';
import type { RunCommandRecord } from './run-folder-wire.js';

export type RunJobAnswer = { laid: string[] } | { place: RunPlace | null } | { command: RunCommandRecord | null } | { collected: CollectedRun | null };

export async function runFolderJob(sys: RunSys, job: RunJob, signal: AbortSignal): Promise<RunJobAnswer> {
  switch (job.op) {
    case 'clear':
      return clearRun(sys, job.stores === true);
    case 'lay':
      return { place: placeOf(sys, layRun(sys, bundleOf(job.bundle), job.macPath)) };
    case 'mount': {
      const record = mountRun(sys);
      return { place: record && placeOf(sys, record) };
    }
    case 'command':
      return { command: await runCommand(sys, job.env, signal) };
    case 'collect':
      return { collected: collectRun(sys, job.counted, job.end) };
    default:
      throw new Error('not a job');
  }
}

export async function runFolderMain(): Promise<void> {
  const stop = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => stop.abort());
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const answer = await (async () => {
    if (process.getuid?.() !== 0) throw new Error('a run folder is made as root');
    return { ok: true as const, ...(await runFolderJob(realRunSys(), JSON.parse(Buffer.concat(chunks).toString('utf8')) as RunJob, stop.signal)) };
  })().catch((err: unknown) => ({ ok: false as const, error: (err instanceof Error ? err.message : String(err)).slice(0, 500) }));
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}
