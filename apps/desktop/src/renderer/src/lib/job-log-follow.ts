import { useEffect, useState } from 'react';
import { logChunkText } from './artifact-log';
import type { ChatArtifact } from './artifacts';

const JOB_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const LOG_TAIL_LINES = 80;
const POLL_MS = 2_000;
const MISS_LIMIT = 4;

export function detachedJobId(artifact: { id: string; kind: string }): string | null {
  if (artifact.kind !== 'log') return null;
  const id = artifact.id.startsWith('tool-') ? artifact.id.slice('tool-'.length) : '';
  if (!id || !JOB_ID_RE.test(id)) return null;
  return id;
}

export function jobLogPaths(jobId: string): { log: string; exit: string } {
  const base = `.context/.sideboard/detached-jobs/${jobId}`;
  return { log: `${base}/log`, exit: `${base}/exit` };
}

type JobSnapshot = { log: string | null; exitCode: number | null };

/** A log's lines, split as a wait splits them, so their positions agree. */
function logLines(text: string | null | undefined): string[] {
  const lines = (text ?? '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * The pane, with the lines of the job's log it does not have yet. Its waits say
 * which lines they read, so this goes by position and never by matching text.
 */
export function followLogContent(
  pane: Pick<ChatArtifact, 'content' | 'chunks'>,
  logText: string | null | undefined,
): string {
  const chunks = pane.chunks ?? (pane.content ? [{ text: pane.content }] : []);
  const lines = logLines(logText);
  // A job's log is one file, appended to even when the job is started again.
  const covered = chunks.reduce((max, c) => Math.max(max, c.to ?? 0), 0);
  const fresh = lines.slice(covered);
  if (!fresh.length) return pane.content;
  const tail = fresh.slice(-LOG_TAIL_LINES).join('\n');
  // Text of its own (a note, a diagnostic) is never given up for the tail.
  const own = pane.chunks?.some((c) => c.to === undefined);
  // The log ran past the pane, or the pane has nothing placed in it: show the tail.
  if (!own && (!covered || fresh.length >= LOG_TAIL_LINES)) return tail;
  return logChunkText([...chunks, { text: tail, from: covered, to: lines.length }]);
}

export function parseExitCode(text: string | null | undefined): number | null {
  const raw = text?.trim() ?? '';
  if (!/^-?\d+$/.test(raw)) return null;
  return Number(raw);
}

export function applyDetachedJobSnapshot(
  artifact: ChatArtifact,
  snap: JobSnapshot,
): ChatArtifact {
  const content = followLogContent(artifact, snap.log);
  let status = artifact.status;
  if (status !== 'ok' && status !== 'failed' && snap.exitCode != null) {
    status = snap.exitCode === 0 ? 'ok' : 'failed';
  }
  if (content === artifact.content && status === artifact.status) return artifact;
  return { ...artifact, content, status };
}

type ReadFile = (
  threadId: string,
  path: string,
) => Promise<{ content: string; binary?: boolean }>;

function defaultReadFile(threadId: string, path: string) {
  return window.sideboard.readFile(threadId, path, true);
}

async function readOptional(
  readFile: ReadFile,
  threadId: string,
  path: string,
): Promise<string | null> {
  try {
    const file = await readFile(threadId, path);
    if (file.binary) return null;
    return file.content;
  } catch {
    return null;
  }
}

/**
 * While a job log is marked working, read its log and exit files.
 * Tool deltas stay empty during a quiet wait, and the pill never clears
 * if the agent stops polling after the process has already exited.
 */
export function useDetachedJobLog(
  artifact: ChatArtifact,
  threadId: string | undefined,
  readFile: ReadFile = defaultReadFile,
): ChatArtifact {
  const jobId = detachedJobId(artifact);
  const [snap, setSnap] = useState<JobSnapshot | null>(null);

  useEffect(() => {
    setSnap(null);
  }, [artifact.id]);

  const finished =
    artifact.status === 'ok' || artifact.status === 'failed' || snap?.exitCode != null;

  useEffect(() => {
    if (!threadId || !jobId || finished) return;
    let cancelled = false;
    let misses = 0;
    let timer = 0;
    const paths = jobLogPaths(jobId);
    const tick = async () => {
      const [log, exitText] = await Promise.all([
        readOptional(readFile, threadId, paths.log),
        readOptional(readFile, threadId, paths.exit),
      ]);
      if (cancelled) return;
      if (log == null && exitText == null) {
        misses += 1;
        if (misses >= MISS_LIMIT) return;
      } else {
        misses = 0;
        const exitCode = parseExitCode(exitText);
        setSnap({ log, exitCode });
        if (exitCode != null) return;
      }
      timer = window.setTimeout(() => {
        void tick();
      }, POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [threadId, jobId, finished, artifact.id, readFile]);

  if (!snap) return artifact;
  return applyDetachedJobSnapshot(artifact, snap);
}
