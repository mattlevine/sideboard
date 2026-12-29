import type { BundleHeader } from '../mirror/bundle.js';
import type { AgentKind, ThreadMessage, ThreadStatus } from '../types/thread.js';
import type { EnvFile, LeftOut } from './env-files/wire.js';

/**
 * What the owner Mac, the cloud host and a reading device say to each other
 * about the mirror (docs/system/self-hosted-cloud.md §25.7, F12). Types and
 * pure helpers only: the phone imports this file.
 *
 * - Writes (owner Mac only): one {@link MirrorCommand} as JSON, sent in
 *   `mirror-part` frames and answered `mirror-ok`.
 * - Reads (any enrolled device): `mirror-list` → `mirror-list-page`, and
 *   `mirror-page` → `mirror-chat-page`. Reading wakes nothing.
 */

export type MirrorChatEntry = {
  chatId: string;
  title: string;
  agent: AgentKind;
  status: ThreadStatus;
  /** The chat waits on the person (a question or an approval). */
  waits: boolean;
  updatedAt: number;
};

export type MirrorWorkspace = {
  /** Opaque: a hash of the checkout path, so no path leaves the Mac. */
  id: string;
  project: string;
  /** Opaque: a hash of the project path. */
  projectId: string;
  /** The project's GitHub `owner/name`, which the host already asks its App about. */
  repo?: string;
  /** The Mac's name, as it pairs. */
  mac?: string;
  title: string;
  branch: string;
  chats: MirrorChatEntry[];
};

/**
 * A project the phone can start a new cloud chat in (C11): an opaque id (a hash
 * of its folder), its name and its GitHub repo. The folder itself does not go.
 */
export type MirrorProject = { id: string; name: string; repo: string; /** Mac to host only, for the clone of a new cloud workspace: the host leaves it out of what devices read. */ identity?: GitIdentity };

/** A workspace as the host lists it. */
export type MirrorRow = MirrorWorkspace & {
  /** Which side leads. Only the Mac does until F11. */
  leader: 'mac' | 'cloud';
  /** F11: why the cloud is not continuing it, for the person. */
  why?: string;
  /** F11: `why` is only a limit that passes by itself (running, or creates per hour): the cloud continues this once it allows. */
  queued?: true;
  /** F11: with `leader: 'cloud'`, the cloud workspace that leads it: the only one its chats are sent to. */
  target?: string;
  macOnline: boolean;
  /** When the Mac last sent its list. */
  syncedAt: number;
};

/** A mirror snapshot's bundles (§25.1), base64: what a takeover builds a checkout from (F11). */
export type MirrorFilesSet = { header: BundleHeader; snapshot: string; commits: string | null; /** What the snapshot names and does not carry, a line each. */ left?: string[]; identity?: GitIdentity };

/** The Mac's git `user.name` and `user.email` for a checkout: only what is set. */
export type GitIdentity = { name?: string; email?: string };

export type MirrorCommand =
  /** Everything that is mirrored: the host deletes its copy of any chat not named. */
  | { cmd: 'directory'; workspaces: MirrorWorkspace[]; projects?: MirrorProject[] }
  /** C4: all of one listed workspace's env files, and what was left out of them (§25.5). */
  | { cmd: 'env'; workspaceId: string; files: EnvFile[]; left: LeftOut[] }
  /** F11: the files of a listed workspace with a turn running; null, with why, when they cannot be sent. */
  | { cmd: 'files'; workspaceId: string; files: MirrorFilesSet | null; why?: string }
  | { cmd: 'have'; chatId: string }
  /** F11: the Mac's session was replaced by the cloud's: drop the copy, so the whole of it is taken again. */
  | { cmd: 'reset-session'; chatId: string }
  /** Replace the stored messages from `from` on with `messages`. */
  | { cmd: 'record'; chatId: string; fields: Record<string, unknown>; from: number; messages: ThreadMessage[] }
  /**
   * An append to one session file (`data`: base64). `end`: how many bytes of it
   * the Mac has to send, so the host knows a copy that stopped part way.
   */
  | { cmd: 'chunk'; chatId: string; harness: 'claude' | 'codex'; sessionId: string; path: string; offset: number; prefixSha256: string; data: string; end?: number };

/** What the host holds of one chat. */
export type MirrorHave = {
  fieldsHash: string | null;
  /** SHA-256 of each stored message's JSON. */
  messages: string[];
  session: { harness: string; sessionId: string; files: Record<string, { size: number; sha256: string }> } | null;
};

/** `now`: the host's clock, which `syncedAt` is in. */
export type MirrorListPage = { rows: MirrorRow[]; next: number | null; macOnline: boolean; now?: number; projects?: MirrorProject[];
  /** §26.6: this host has workspaces and creates orchestration chats. On the first page only, as `projects` is. */
  orchestration?: true };

export type MirrorTranscript = {
  chatId: string;
  title: string;
  messages: ThreadMessage[];
  more: boolean;
  from: number;
  status: ThreadStatus;
};

/** Characters of a command's JSON in one frame: sealed and base64, far under the relay's frame limit. */
export const MIRROR_PART_CHARS = 200_000;
/** The largest command the host puts together. */
export const MIRROR_COMMAND_CHARS = 48 * 1024 * 1024;

export function mirrorParts(command: MirrorCommand): string[] {
  const text = JSON.stringify(command);
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += MIRROR_PART_CHARS) parts.push(text.slice(at, at + MIRROR_PART_CHARS));
  return parts;
}

export const MIRROR_CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The mirror writes paths of the Mac as placeholders; a reader shows them relative. */
export function withoutMirrorPlaceholders(text: string): string {
  return text.replace(/\{\{sideboard:(worktree|repo)\}\}\/?/g, '');
}
