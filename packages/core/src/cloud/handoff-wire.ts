import type { MirrorFilesSet } from './mirror-wire.js';

/**
 * What the cloud host hands a workspace machine that takes over from the owner
 * Mac (docs/system/self-hosted-cloud.md §25.3, F11): the files, and each
 * chat's record and session. It goes over the control channel in parts, before
 * any turn runs there.
 */

export type HandoffSession = { harness: 'claude' | 'codex'; sessionId: string; files: { path: string; data: string }[] };

export type HandoffChat = {
  chatId: string;
  title: string;
  /** The mirrored chat record's fields and messages (`mirror/chat-record.ts`). */
  record: { fields: Record<string, unknown>; messages: unknown[] } | null;
  session: HandoffSession | null;
  /** Coming back: the messages still waiting in the cloud's queue. */
  queued?: string[];
  /** Coming back: stopped there, so what is queued waits for the next send. */
  parked?: true;
  /** Coming back: archived there. */
  archived?: true;
  /** Coming back: how its last turn there ended. */
  last?: 'running' | 'done' | 'failed' | 'stopped' | 'killed';
};

/** `again`: for a workspace used before, whose own files and chats these replace. */
export type HandoffPackage = { v: 1; files: MirrorFilesSet | null; chats: HandoffChat[]; again?: boolean };

/**
 * The same coming back. `from`: the Mac's snapshot the cloud started from, the
 * base both sides hold. `lost`: why there is nothing to bring back.
 */
/** `envError`: the env files there could not be read, so what changed in them stays in the cloud copy. */
export type HandbackPackage = HandoffPackage & { from: string | null; lost?: string; env?: ReturnedEnvFile[]; envError?: string; born?: ClonedAt | 'no-checkout' };

/** Where a workspace created in the cloud was cloned: the commit, and the branch it was on (null: detached). */
export type ClonedAt = { head: string; branch: string | null };

/** An env file the cloud changed (`created`: it was never delivered there). The Mac writes it only on the person's yes. */
export type ReturnedEnvFile = { path: string; data: string; created?: true };

/** Characters of the package in one frame: doubled at worst by JSON escaping, and still under the channel's 1 MiB. */
export const HANDOFF_PART_CHARS = 400_000;
export const HANDOFF_MAX_PARTS = 400;

export function handoffParts(pkg: HandoffPackage): string[] {
  const text = JSON.stringify(pkg);
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += HANDOFF_PART_CHARS) parts.push(text.slice(at, at + HANDOFF_PART_CHARS));
  return parts;
}
