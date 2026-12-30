import type { MessagePart } from '@sideboard-ai/core';
import {
  asRecord,
  inferJobLogStatus,
  parseLogStatus,
  parseMaybeJson,
  str,
  unwrapToolResultPayload,
  type ArtifactLogStatus,
} from './artifact-record';
import { isRead, type LogChunk } from './artifact-log';
import type { ChatArtifact } from './artifacts';

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function isJobWaitTool(shortName: string): boolean {
  return /^(wait_for_job|stop_job)$/i.test(shortName);
}

function isShellTool(shortName: string): boolean {
  return /^(bash|shell|zsh)$/i.test(shortName);
}

function jobIdFromCommand(blob: string): string | undefined {
  const fromArg =
    /detached-job\.(?:js|cjs)["']?\s+(?:start|wait|stop|status|ui)\s+([A-Za-z0-9._-]{1,64})/i.exec(
      blob,
    );
  const token = fromArg?.[1];
  // `wait --pid-file` / `ui --title` are flags, not kebab job ids.
  if (token && !token.startsWith('-')) return token;
  const fromPath = /detached-jobs[/\\]([A-Za-z0-9._-]{1,64})(?:[/\\]|$)/i.exec(blob);
  return fromPath?.[1];
}

function looksLikeJobPayload(rec: Record<string, unknown>): boolean {
  if (typeof rec.stillRunning === 'boolean' && (parseLogStatus(rec.status) || str(rec.id) || typeof rec.ok === 'boolean')) {
    return true;
  }
  if (typeof rec.delta === 'string' && (parseLogStatus(rec.status) || str(rec.id))) return true;
  if (rec.started === true || rec.reason === 'already-running') return true;
  if (typeof rec.stopped === 'boolean' && (str(rec.id) || parseLogStatus(rec.status))) {
    return true;
  }
  return false;
}

export function lastCompletedJobPayload(
  parts: MessagePart[] | undefined,
): Record<string, unknown> | undefined {
  if (!parts?.length) return undefined;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (!part || part.type !== 'tool') continue;
    if (part.status === 'running') continue;
    const payload = jobPayloadFromResult(part.result);
    if (payload && payload.duplicate !== true) return payload;
  }
  return undefined;
}

function jobPayloadFromResult(result: unknown): Record<string, unknown> | undefined {
  const unwrapped = unwrapToolResultPayload(result);
  const rec = asRecord(unwrapped);
  if (rec && looksLikeJobPayload(rec)) return rec;
  const text =
    typeof unwrapped === 'string'
      ? unwrapped
      : (str(rec?.stdout) ?? str(rec?.output) ?? str(rec?.text));
  if (!text?.trim()) return undefined;
  const trimmed = text.trim();
  const parsed = asRecord(parseMaybeJson(trimmed));
  if (parsed && looksLikeJobPayload(parsed)) return parsed;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = asRecord(parseMaybeJson(trimmed.slice(start, end + 1)));
    if (sliced && looksLikeJobPayload(sliced)) return sliced;
  }
  return undefined;
}

function jobLogArtifact(opts: {
  id: string;
  title: string;
  content: string;
  status: ArtifactLogStatus;
  phase?: string;
  chunk: Omit<LogChunk, 'text'>;
}): ChatArtifact {
  return {
    id: `tool-${opts.id}`,
    title: opts.title,
    kind: 'log',
    language: 'log',
    content: opts.content,
    source: 'tool',
    status: opts.status,
    phase: opts.phase,
    mode: 'append',
    // A read of one blank line has no text and is still a line.
    ...(opts.content || isRead(opts.chunk)
      ? { chunks: [{ ...opts.chunk, text: opts.content }] }
      : {}),
  };
}

/** wait_for_job / stop_job / shell detached-job JSON → append-only log pane. */
export function extractJobLogArtifact(
  shortName: string,
  part: Extract<MessagePart, { type: 'tool' }>,
  input: Record<string, unknown> | undefined,
  result: unknown,
): ChatArtifact | undefined {
  const blob = [
    part.detail,
    part.description,
    str(input?.command),
    str(input?.cmd),
    input ? JSON.stringify(input) : '',
  ]
    .filter(Boolean)
    .join(' ');
  const waitStop = isJobWaitTool(shortName);
  const fromShell = isShellTool(shortName) && /detached-job\.(?:js|cjs)\b/i.test(blob);
  if (!waitStop && !fromShell) return undefined;

  const payload = jobPayloadFromResult(result);
  // A batched repeat answered while another call held: not a reading of the job.
  // Its "running" would override the holding call, which comes before it.
  if (payload?.duplicate === true) return undefined;
  const id =
    str(payload?.id) ??
    str(payload?.artifact_id) ??
    str(input?.id) ??
    jobIdFromCommand(blob);
  if (!id) return undefined;

  const stopCmd = /^stop_job$/i.test(shortName) || /\bstop\s+[A-Za-z0-9._-]{1,64}\b/i.test(blob);
  const startCmd = fromShell && /\bstart\b/i.test(blob);
  const status =
    inferJobLogStatus(payload) ??
    (stopCmd && (payload || part.status === 'done' || part.status === 'error')
      ? 'failed'
      : startCmd || part.status === 'running'
        ? 'running'
        : part.status === 'error'
          ? 'failed'
          : 'ok');
  const delta =
    typeof payload?.delta === 'string'
      ? payload.delta
      : typeof payload?.content === 'string'
        ? payload.content
        : '';
  const [from, to] = [num(payload?.fromLine), num(payload?.toLine)];
  // The log tail ends in a newline, which would hide that the pane already has it.
  const progress = str(payload?.progress)?.replace(/\n+$/, '');
  const tail = !isRead({ from, to }) && progress && progress !== '(no log yet)' ? progress : '';
  const content = delta || tail;

  return jobLogArtifact({
    id,
    title: str(payload?.title) ?? str(input?.title) ?? id,
    content,
    status,
    phase: str(payload?.phase),
    chunk: { call: part.id, from, to },
  });
}
