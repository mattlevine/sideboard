import type { AcceptOptions } from './accept-chunk.js';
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
 * session files of headless turns (`-p`, as Sideboard launches it): plain
 * turns, tool calls (Bash, Write), a subagent, `/compact`, `/rename` and
 * `/clear`, in the main file and in `subagents/`. Types seen only in an
 * interactive session (`file-history-snapshot`) are not here: a session that
 * has one falls back to text rather than being trusted unseen.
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
]);

/** Is this file one the CLI reads records from on resume (not a saved tool result)? */
function isTranscript(harness: MirrorHarness, id: string, path: string): boolean {
  if (!path.endsWith('.jsonl')) return false;
  return harness === 'codex' || path === `${id}.jsonl` || path.startsWith(`${id}/subagents/`);
}

/**
 * Why these bytes may not be appended to a transcript, or null. Whole lines only: a chunk the sender cut
 * mid-record cannot be judged. `atStart`: the bytes are the start of the file.
 */
export function unsafeTranscriptBytes(harness: MirrorHarness, bytes: Uint8Array, atStart = false): string | null {
  if (bytes.length === 0) return null;
  if (bytes[bytes.length - 1] !== 0x0a) return 'the chunk ends in the middle of a record';
  const lines = Buffer.from(bytes).toString('utf8').split('\n');
  lines.pop(); // what follows the last newline: nothing
  for (const [i, line] of lines.entries()) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      return `line ${i + 1} is not JSON`;
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) return `line ${i + 1} is not a JSON object`;
    if (harness === 'codex' && (record as { type?: unknown }).type === 'session_meta' && !(atStart && i === 0)) {
      return `line ${i + 1} is a second session_meta, which would make the resume forget what came before`;
    }
    if (harness === 'claude') {
      const type = (record as { type?: unknown }).type;
      if (typeof type !== 'string' || !CLAUDE_RECORD_TYPES.has(type)) return `line ${i + 1} is a ${typeof type === 'string' ? `"${type.slice(0, 40)}"` : 'typeless'} record, which a session may not gain`;
    }
  }
  return null;
}

/** What the receiver of session `id` on `harness` takes. */
export function sessionAcceptOptions(harness: MirrorHarness, id: string): AcceptOptions {
  return {
    allow: (path) => isSessionPath(harness, id, path),
    // Two chunks creating two rollouts for one id must not both pass.
    ...(harness === 'codex' ? { serializeBy: () => `codex-session:${id.toLowerCase()}` } : {}),
    check: async ({ root, path, offset, bytes }) => {
      if (isTranscript(harness, id, path)) {
        const why = unsafeTranscriptBytes(harness, bytes, offset === 0);
        if (why) return { reason: 'unsafe record', detail: `${path}: ${why}` };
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
