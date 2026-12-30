import { useEffect, useState } from 'react';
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

export function tailLog(text: string, maxLines = LOG_TAIL_LINES): string {
  const trimmed = text.replace(/\s+$/, '');
  if (!trimmed) return '';
  const lines = trimmed.split('\n');
  if (lines.length <= maxLines) return trimmed;
  return lines.slice(-maxLines).join('\n');
}

/**
 * File tail wins when the pane is empty or only holds a fragment of that tail.
 * A sliding window shares a suffix with the pane: append only the new lines.
 * When the window jumps past the pane, the file tail is the live end.
 */
export function followLogContent(current: string, logText: string | null | undefined): string {
  const tailed = stripAnsi(tailLog(logText ?? ''));
  if (!tailed) return current;
  // A stored wait result may have lost its color codes, so compare without them.
  const shown = stripAnsi(current);
  const cur = shown.trim();
  if (!cur) return tailed;
  if (tailed.includes(cur)) return tailed;
  if (shown.includes(tailed)) return current;
  const extra = linesAfterOverlap(cur, tailed);
  if (extra == null) return tailed;
  if (!extra) return current;
  const head = shown.endsWith('\n') ? shown : `${shown}\n`;
  return `${head}${extra}`;
}

/**
 * A pane with a `present_artifact` note never lines up with the file's tail,
 * which would take its place. Keep its lines, and add only the file's lines
 * after the last one it has.
 */
function followAroundNotes(current: string, logText: string | null | undefined): string {
  const log = stripAnsi(logText ?? '').replace(/\s+$/, '');
  if (!log) return current;
  const all = log.split('\n');
  const known = new Set(all);
  const shown = stripAnsi(current).replace(/\s+$/, '');
  const job = shown.split('\n').filter((line) => known.has(line));
  // A job line the file cannot account for means this read is older than the pane.
  if (!holdsInOrder(all, job)) return current;
  const extra = all.slice(endInLog(job, all)).slice(-LOG_TAIL_LINES);
  if (!extra.length) return current;
  return [...(shown ? [shown] : []), ...extra].join('\n');
}

/** Whether every line of `job` appears in `all`, in order, with or without gaps. */
function holdsInOrder(all: string[], job: string[]): boolean {
  let next = 0;
  for (const line of all) {
    if (next < job.length && line === job[next]) next++;
  }
  return next === job.length;
}

/** The index in `all` just past where the longest run ending `job` last appears. */
function endInLog(job: string[], all: string[]): number {
  let end = 0;
  let best = 0;
  for (let i = all.length; i > best; i--) {
    let n = 0;
    while (n < job.length && n < i && all[i - 1 - n] === job[job.length - 1 - n]) n++;
    if (n > best) {
      best = n;
      end = i;
    }
  }
  return end;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/** New lines after the longest suffix/prefix overlap, or null when the windows share none. */
function linesAfterOverlap(current: string, next: string): string | null {
  const curLines = current.split('\n');
  const nextLines = next.split('\n');
  const max = Math.min(curLines.length, nextLines.length);
  for (let k = max; k >= 1; k--) {
    let match = true;
    for (let i = 0; i < k; i++) {
      if (curLines[curLines.length - k + i] !== nextLines[i]) {
        match = false;
        break;
      }
    }
    if (!match) continue;
    return nextLines.slice(k).join('\n');
  }
  return null;
}

export function parseExitCode(text: string | null | undefined): number | null {
  const raw = text?.trim() ?? '';
  if (!/^-?\d+$/.test(raw)) return null;
  return Number(raw);
}

export function applyDetachedJobSnapshot(
  artifact: ChatArtifact,
  snap: { log: string | null; exitCode: number | null },
): ChatArtifact {
  // Only a job's own chunks say whether they are a tail; a note's does not.
  const noted = artifact.chunks?.some((chunk) => chunk.tail === undefined);
  const follow = noted ? followAroundNotes : followLogContent;
  const content = follow(artifact.content, snap.log);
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
  const [snap, setSnap] = useState<{ log: string | null; exitCode: number | null } | null>(null);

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
