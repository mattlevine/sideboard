import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { MessagePart, ThreadMessage } from '../types/thread.js';
import { appDataDir } from './paths.js';

/**
 * Person-facing reply for the in-flight turn (`post_to_person`).
 * MCP writes it; the host prefers it as agent `message.text` when the turn
 * finishes so phone / get_turn_result / Slack / Brightsy show that post.
 * Desktop still renders the full session from `parts` (inline Worked-for).
 */

export type PersonPostRecord = {
  text: string;
  updatedAt: string;
};

function personPostPath(threadId: string): string {
  const dir = join(appDataDir(), 'threads');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${threadId}.person-post.json`);
}

function partsHaveAssistantText(parts: MessagePart[] | undefined): boolean {
  if (!parts?.length) return false;
  return parts.some((p) => p.type === 'text' && p.text.trim());
}

/** Prefer a non-empty person post over the harness assistant text. */
export function preferPersonPostText(
  assistantText: string,
  personPost: string | null | undefined,
): string {
  const post = personPost?.trim();
  if (post) return post;
  return assistantText;
}

/**
 * When a finished agent turn has a pending person post, use it as `text`
 * (remotes / get_turn_result). If parts have no assistant text yet, add one
 * so the desktop session still shows the reply beside Worked-for.
 */
export function applyPersonPostToAgentMessage(
  message: ThreadMessage,
  personPost: string | null | undefined,
): ThreadMessage {
  if (message.role !== 'agent') return message;
  const post = personPost?.trim();
  if (!post) return message;
  const text = preferPersonPostText(message.text, post);
  const parts = message.parts ? [...message.parts] : [];
  if (!partsHaveAssistantText(parts)) {
    parts.push({ type: 'text', text: post });
  }
  return {
    ...message,
    text,
    parts: parts.length > 0 ? parts : undefined,
  };
}

export function writePersonPost(threadId: string, text: string): PersonPostRecord {
  const id = threadId.trim();
  if (!id) throw new Error('post_to_person needs SIDEBOARD_THREAD_ID');
  const trimmed = text.trim();
  if (!trimmed) throw new Error('post_to_person requires non-empty text');
  const record: PersonPostRecord = {
    text: trimmed,
    updatedAt: new Date().toISOString(),
  };
  const path = personPostPath(id);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), 'utf8');
  renameSync(tmp, path);
  return record;
}

export function readPersonPost(threadId: string): PersonPostRecord | null {
  const id = threadId.trim();
  if (!id) return null;
  const path = personPostPath(id);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as PersonPostRecord;
    if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) return null;
    return { text: raw.text.trim(), updatedAt: String(raw.updatedAt ?? '') };
  } catch {
    return null;
  }
}

/** Read and delete the pending person post (turn finished or discarded). */
export function takePersonPost(threadId: string): string | null {
  const record = readPersonPost(threadId);
  clearPersonPost(threadId);
  return record?.text ?? null;
}

export function clearPersonPost(threadId: string): void {
  const id = threadId.trim();
  if (!id) return;
  const path = personPostPath(id);
  if (!existsSync(path)) return;
  try {
    unlinkSync(path);
  } catch {
    // ignore
  }
}

/**
 * Prepare a message for appendMessage: drop leftover posts on user turns;
 * prefer post_to_person as agent text when the turn finished (durationMs set).
 */
export function messageForAppend(threadId: string, message: ThreadMessage): ThreadMessage {
  if (message.role === 'user') {
    clearPersonPost(threadId);
    return message;
  }
  if (message.role === 'agent' && message.durationMs != null) {
    return applyPersonPostToAgentMessage(message, takePersonPost(threadId));
  }
  return message;
}
