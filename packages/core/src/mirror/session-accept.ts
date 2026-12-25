import type { AcceptOptions } from './accept-chunk.js';
import { CLAUDE_REFUSED_RECORD_REASONS, CLAUDE_RECORD_SHAPES } from './record-shapes.js';
import { codexRollouts, isSessionPath, type MirrorHarness } from './session-files.js';

/**
 * What a receiver takes of a session (docs/system/self-hosted-cloud.md §25.2):
 * which paths, and what the bytes of a transcript may be. `acceptChunk` only
 * makes sure a file grows by an append; this decides what may be appended,
 * because a line in a session file is something the next resume acts on.
 *
 * **Claude** resumes in the folder a `worktree-state` record names. Measured
 * on 2.1.347 and 2.1.358 with the real CLIs (`session-resume.e2e.test.ts`): a
 * resumed session whose file ends in `worktree-state` with `worktreePath`
 * set to another checkout runs its tools there, not where `--resume` was
 * started. A `cwd` on a `user`, `assistant`, `attachment` or `system` record,
 * or records named `cwd`, `last-cwd`, `original-cwd`, or a `worktree-state`
 * with no worktree, changed nothing. So a transcript is taken line by line
 * against the record types the CLI writes in a headless turn, and no other:
 * a type not in the list (`worktree-state` among them) refuses the chunk.
 *
 * **Codex** takes `--cd`, which wins: a `session_meta` or `turn_context`
 * appended with another `cwd` made no difference to where its tools ran on
 * 0.177.4 or 0.180.0, and a `turn_context` with a wider `sandbox_policy` or
 * `permission_profile` did not widen what a resumed turn could write (the
 * launch's `--sandbox` stands). An appended `session_meta` did make the resume
 * forget everything before it; Codex writes one, as the file's first line,
 * and none after (checked across resumes on both versions, a tool call and
 * `/compact`), so a later one is refused. Other lines are only required to be
 * JSON objects. What it must not have is a second rollout file for the id
 * (Codex resumes the newest it finds, by date, so a later-dated copy replaces
 * the history): a path other than the one the receiver holds is refused, and
 * where two exist nothing is taken.
 */

/**
 * The `type` of every record Claude Code 2.1.347 and 2.1.358 wrote in the
 * session files of headless turns (`-p`, as the cloud launches it) and of the
 * Agent SDK turns the Mac's local chats run, with an API key and with a stored
 * login: plain turns, tool calls (Bash, Write), a subagent, `/compact`,
 * `/rename` and `/clear`, in the main file and in `subagents/`. A type not
 * here is refused: the session falls back to text rather than being trusted
 * unseen, and the refusal names the type (`recordType`) so the host can log
 * it (`refusal-audit.ts`) and a person can judge it.
 *
 * Four were missing from the first list, and each is written by an ordinary
 * session of a signed-in person (measured, both versions, `session-records.e2e.test.ts`):
 * - `session-owner`: line 1 and again after each turn of any session made with a
 *   stored login (not an API key): `{accountUuid, organizationUuid, sessionId}`.
 * - `ai-title`: the session's generated name (`{aiTitle, sessionId}`), on SDK turns.
 * - `pr-link`: a `gh pr create` in a Bash call
 *   (`{sessionId, prNumber, prUrl, prRepository, timestamp}`).
 * - `derived-from`: `{v: 1, sessionId, sessions: [{type: 'claude_code_session',
 *   id, via: 'resume' | 'compact'}]}`, seen in real Mac sessions, at the session's own
 *   id, mid-file after a resume or a compact. What writes it was not found: neither
 *   a resume across both versions, `/compact`, nor `--fork-session`, on either version
 *   and launch, wrote one against the fake model server.
 * None of the four moves a resume. Forged variants appended to a session, or put
 * on line 1, did nothing on either version and either launch (`-p`, SDK): another
 * account and organization in `session-owner` (the request still named the stored
 * login's account; with an API key there is no account to switch to), a `pr-link`
 * to another repository, an `ai-title` that reads like an instruction (it never
 * reached a model request), and a `derived-from` naming another session in the same
 * folder, and a path, (that session's content never reached a request). Each ran
 * its tools in its own folder and remembered its own history.
 *
 * Two more, `data-flow-records` and `data-flow-incomplete`, are written once per turn
 * by every launch (`-p`, SDK, an API key, a stored login, both versions) when the
 * CLI's feature gate `tengu_pewter_grebe` is on, as it is on the Mac's CLIs. (The
 * rig used to set `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which keeps the CLI
 * from reading its gates; `turnFor`'s `gates` seeds that gate and leaves the
 * variable out.) They are taken with a shape check (`record-shapes.ts`): 64
 * forged variants each, on both versions, left the resumed request, its tools, its
 * system prompt and its headers exactly as a control resume made them, and made no
 * request and no file.
 *
 * Not taken, judged: `file-history-snapshot` and `file-history-delta`. A resume
 * ignores them, but a rewind deletes the file a forged one names, outside the
 * checkout (`CLAUDE_REFUSED_RECORD_REASONS` says why, and a shape cannot tell a
 * forged line from a real one).
 */
export const CLAUDE_RECORD_TYPES: ReadonlySet<string> = new Set([
  'user',
  'assistant',
  'system',
  'attachment',
  'queue-operation',
  'last-prompt',
  'mode',
  'custom-title',
  'agent-name',
  'api-request',
  'api-request-blob',
  'api-request-shape',
  'api-request-route',
  'atis-latch',
  'cost-state',
  'call-started',
  'tools-used',
  'session-owner',
  'ai-title',
  'pr-link',
  'derived-from',
  'data-flow-records',
  'data-flow-incomplete',
]);

/**
 * Is this file one the CLI reads records from on resume (not a saved tool result)?
 * Judged without regard to case, so a name `isSessionPath` would not have let
 * through (it takes only exact names) is still checked as a transcript if it
 * ever is let through: on the Mac's disk `<ID>.JSONL` is the same file as `<id>.jsonl`.
 */
function isTranscript(harness: MirrorHarness, id: string, path: string): boolean {
  const lower = path.toLowerCase();
  if (!lower.endsWith('.jsonl')) return false;
  return harness === 'codex' || lower === `${id}.jsonl` || lower.startsWith(`${id}/subagents/`);
}

/**
 * A record's `type`, fit to put in a log line. A type the sender chose is logged only when it is a plain short name
 * (`^[a-z0-9_-]{1,40}$`, how every type the CLIs write looks); anything else is `(invalid)`, so a forged type cannot put
 * 40 characters of its own choosing into the audit log.
 */
export function loggableType(type: string): string {
  return /^[a-z0-9_-]{1,40}$/.test(type) ? type : '(invalid)';
}

export interface TranscriptVerdict {
  /** Why the bytes may not be appended. Never holds the content of a line. */
  why: string;
  /** For a refused record type: its name, made fit to log. */
  recordType?: string;
}

/**
 * Why these bytes may not be appended to a transcript, or null. Whole lines only: a chunk the sender cut
 * mid-record cannot be judged. `atStart`: the bytes are the start of the file.
 */
export function unsafeTranscriptBytes(harness: MirrorHarness, bytes: Uint8Array, atStart = false): string | null {
  return inspectTranscriptBytes(harness, bytes, atStart)?.why ?? null;
}

/** As {@link unsafeTranscriptBytes}, with the refused record's type name besides the reason. */
export function inspectTranscriptBytes(harness: MirrorHarness, bytes: Uint8Array, atStart = false): TranscriptVerdict | null {
  if (bytes.length === 0) return null;
  if (bytes[bytes.length - 1] !== 0x0a) return { why: 'the chunk ends in the middle of a record' };
  const lines = Buffer.from(bytes).toString('utf8').split('\n');
  lines.pop(); // what follows the last newline: nothing
  for (const [i, line] of lines.entries()) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      return { why: `line ${i + 1} is not JSON` };
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) return { why: `line ${i + 1} is not a JSON object` };
    if (harness === 'codex' && (record as { type?: unknown }).type === 'session_meta' && !(atStart && i === 0)) {
      return { why: `line ${i + 1} is a second session_meta, which would make the resume forget what came before`, recordType: 'session_meta' };
    }
    if (harness === 'claude') {
      const type = (record as { type?: unknown }).type;
      if (typeof type !== 'string') return { why: `line ${i + 1} is a typeless record, which a session may not gain` };
      if (!CLAUDE_RECORD_TYPES.has(type)) {
        const reason = CLAUDE_REFUSED_RECORD_REASONS.get(type);
        return { why: `line ${i + 1} is a "${loggableType(type)}" record, which a session may not gain${reason ? `: ${reason}` : ''}`, recordType: loggableType(type) };
      }
      const badShape = CLAUDE_RECORD_SHAPES.get(type)?.(record as Record<string, unknown>);
      if (badShape) return { why: `line ${i + 1} is a "${loggableType(type)}" record of a shape the CLI does not write: ${badShape}`, recordType: loggableType(type) };
    }
  }
  return null;
}

/** A chunk the receiver turned away for a record it will not take: what the host logs (never a line's content). */
export interface RecordRefusal {
  harness: MirrorHarness;
  /** The session's file, relative to the session root. */
  path: string;
  /** The type name of the record (made fit to log); absent when the line had none or was not a record. */
  recordType?: string;
  why: string;
}

/**
 * What the receiver of session `id` on `harness` takes. `onRefused` is told of
 * each chunk turned away for an unsafe record, with its type name: the CLI
 * updates itself and new record types will show up, so the host should log
 * them (`harness`, `path`, `recordType` only; nothing of the line).
 */
export function sessionAcceptOptions(harness: MirrorHarness, id: string, onRefused?: (refusal: RecordRefusal) => void): AcceptOptions {
  return {
    allow: (path) => isSessionPath(harness, id, path),
    // Two chunks creating two rollouts for one id must not both pass.
    ...(harness === 'codex' ? { serializeBy: () => `codex-session:${id}` } : {}),
    check: async ({ root, path, offset, bytes }) => {
      if (isTranscript(harness, id, path)) {
        const verdict = inspectTranscriptBytes(harness, bytes, offset === 0);
        if (verdict) {
          onRefused?.({ harness, path, ...(verdict.recordType ? { recordType: verdict.recordType } : {}), why: verdict.why });
          return { reason: 'unsafe record', detail: `${path}: ${verdict.why}`, ...(verdict.recordType ? { recordType: verdict.recordType } : {}) };
        }
      }
      if (harness === 'codex') {
        const held = await codexRollouts(root, id);
        if (held.length > 1) return { reason: 'second rollout', detail: `${held.length} rollout files for this session are already here; none is taken` };
        if (held.length === 1 && held[0]!.path !== path) return { reason: 'second rollout', detail: `this session's rollout is ${held[0]!.path}, not ${path}` };
      }
      return null;
    },
  };
}
