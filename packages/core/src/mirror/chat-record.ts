import { createHash } from 'node:crypto';
import type { Autonomy, Thread, ThreadMessage } from '../types/thread.js';

/**
 * The chat itself, mirrored beside its session file (docs/system/self-hosted-cloud.md §25.2): messages with
 * their ids and parts, the queue, open questions, and the model, effort, Plan
 * and autonomy it runs with. One side writes it; joining two histories after
 * a split is a later slice.
 *
 * It carries no path of the machine it came from (the checkout and project
 * folders are written as placeholders and put back as the receiver's own),
 * and none of the session file's bytes: `sessionId` and the harness say which
 * session goes with it, the file travels on its own (`upload-plan.ts`).
 */

export const CHAT_RECORD_VERSION = 1;

/**
 * What a chat record carries of a {@link Thread}, and so all it can set on a
 * receiver's chat: `installChatRecord` picks these and nothing else, whatever
 * else a record holds. Not here, on purpose: the chat's status, paths, PR and
 * process fields (the receiver's own), and `approvedMcpServers`, which grants
 * the chat tool permissions, so each side's approvals are its person's own
 * and never travel.
 */
export const CHAT_RECORD_FIELDS = [
  'title',
  'agent',
  'acpHarness',
  'model',
  'effort',
  'fast',
  'planMode',
  'autonomy',
  'isolateCodexPlugins',
  'sessionId',
  'queue',
  'queueAttachments',
  'queuePerson',
  'agentBlock',
  'dismissedQuestionSignature',
  'attachments',
  'compactedMessages',
] as const satisfies ReadonlyArray<keyof Thread>;

type CarriedField = (typeof CHAT_RECORD_FIELDS)[number];

/** A message with the id it has on both sides. */
export type RecordMessage = ThreadMessage & { id: string };

export interface ChatRecord {
  version: typeof CHAT_RECORD_VERSION;
  /** The chat's id on the side that wrote the record. */
  chatId: string;
  fields: Partial<Pick<Thread, CarriedField>>;
  messages: RecordMessage[];
}

export interface LocalPaths {
  /** The receiver's checkout of this chat. */
  worktreePath: string;
  /** The receiver's copy of the project's folder. */
  repoPath: string;
  /**
   * The autonomy the receiver's chat has now. A record carries the sender's
   * setting, but never raises the receiver's: `full` means no permission
   * prompts, which the person gives on the machine that runs the agent.
   */
  autonomy: Autonomy;
}

// Lower-case, as `session-files.ts` takes it: an id with capitals names no session file.
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const WORKTREE = '{{sideboard:worktree}}';
const REPO = '{{sideboard:repo}}';

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A path as a whole path: not the middle of a longer one (`/a/bc` is not
 * `/a/b`), and a sentence's full stop after it is not a file extension.
 */
const pathPattern = (path: string) => new RegExp(`(?<![A-Za-z0-9_.\\-/])${escapeRegExp(path.replace(/\/+$/, ''))}(?![A-Za-z0-9_\\-]|\\.[A-Za-z0-9])`, 'g');

/** Rewrites every string in `value` (not object keys), longest path first so a checkout inside a project folder is not half-rewritten. */
function mapStrings<T>(value: T, swap: (s: string) => string): T {
  if (typeof value === 'string') return swap(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, swap)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, swap)])) as T;
  }
  return value;
}

const rewrite = <T>(value: T, pairs: Array<[string, string]>): T => {
  const patterns = [...pairs].filter(([from]) => from.replace(/\/+$/, '')).sort((a, b) => b[0].length - a[0].length).map(([from, to]) => [pathPattern(from), to] as const);
  return mapStrings(value, (s) => patterns.reduce((text, [re, to]) => text.replace(re, () => to), s));
};

/**
 * A message's id: the same on both sides and unchanged as the message is
 * edited (a streamed agent message keeps its id as its text grows), so it
 * comes from what does not change: the role, the time it was written, and
 * which of the messages with that role and time it is.
 */
export function messageIds(messages: ThreadMessage[]): string[] {
  const seen = new Map<string, number>();
  return messages.map((m) => {
    const key = `${m.role}|${m.ts}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return `m_${createHash('sha256').update(`${key}|${n}`).digest('hex').slice(0, 16)}`;
  });
}

/** The chat as a record for another machine. `thread`'s own paths are written as placeholders. */
export function exportChatRecord(thread: Thread): ChatRecord {
  const ids = messageIds(thread.messages);
  const paths: Array<[string, string]> = [[thread.worktreePath, WORKTREE], [thread.repoPath, REPO]];
  const fields: ChatRecord['fields'] = {};
  for (const key of CHAT_RECORD_FIELDS) if (thread[key] !== undefined) (fields as Record<string, unknown>)[key] = thread[key];
  return structuredClone({
    version: CHAT_RECORD_VERSION,
    chatId: thread.id,
    fields: rewrite(fields, paths),
    messages: rewrite(thread.messages.map((m, i) => ({ ...m, id: ids[i]! })), paths),
  });
}

/**
 * What to set on the receiver's chat from a record: its fields, and its
 * messages, with the placeholders replaced by the receiver's paths. A patch
 * for `updateThread` (or a spread over a new row), not a whole chat: its
 * status, PR cache and process ids are the receiver's own.
 */
export function installChatRecord(record: ChatRecord, local: LocalPaths): Partial<Thread> {
  if (record?.version !== CHAT_RECORD_VERSION) throw new Error(`unsupported chat record version: ${String(record?.version)}`);
  const back = (value: unknown) =>
    mapStrings(value, (s) => s.split(WORKTREE).join(local.worktreePath).split(REPO).join(local.repoPath));
  // Pick, never spread: a record is another machine's word, and a key it adds is not ours to set.
  const carried = (record.fields ?? {}) as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of CHAT_RECORD_FIELDS) if (Object.hasOwn(carried, key) && carried[key] !== undefined) fields[key] = back(structuredClone(carried[key]));
  // A session id is a session id, not a path or a flag; and a chat never gets more autonomy than it has here.
  if (fields.sessionId !== undefined && fields.sessionId !== null && !(typeof fields.sessionId === 'string' && SESSION_ID.test(fields.sessionId))) delete fields.sessionId;
  if (fields.autonomy !== undefined) fields.autonomy = fields.autonomy === 'full' && local.autonomy === 'full' ? 'full' : 'default';
  const messages = back(structuredClone(record.messages)) as RecordMessage[];
  return {
    ...fields,
    messages: messages.map(({ id: _id, ...message }) => message),
    worktreePath: local.worktreePath,
    repoPath: local.repoPath,
  } as Partial<Thread>;
}
