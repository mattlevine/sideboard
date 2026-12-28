import { normalizeWorktreePath } from '../../git/worktree-labels.js';
import type { Thread } from '../../types/thread.js';

/**
 * Which workspaces the cloud could continue, and so which the Mac fences
 * (docs/system/self-hosted-cloud.md §25.3, "Not fenced, so not taken over").
 * A workspace is left alone when any turn running in it could not move: the
 * turn goes on here, offline or not, and the person is told why.
 */

/** The harnesses a cloud workspace runs (§27.3). */
export const CLOUD_HARNESSES = new Set(['claude', 'codex']);

/** Tools that only this Mac has: a turn using one cannot move. */
const MAC_ONLY_TOOL = /claude[-_]in[-_]chrome|computer[-_]use|run_dev_script|stop_dev_script|ios[-_]simulator|xcodebuild/i;

export const isMacOnlyTool = (name: string): boolean => MAC_ONLY_TOOL.test(name);

const LOOPBACK = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i;

/** A model this Mac serves itself: the cloud cannot reach it. */
export function servedByThisMac(env: NodeJS.ProcessEnv = process.env): boolean {
  return [env.ANTHROPIC_BASE_URL, env.OPENAI_BASE_URL].some((url) => url !== undefined && LOOPBACK.test(url.trim()));
}

/** A workspace of the mirror list, as the Mac has it. */
export type MirroredWorkspace = { id: string; path: string };

export type Claim = {
  id: string;
  path: string;
  /** Chats with a turn going here. */
  running: Thread[];
  /** Why the Mac keeps this one, or null: the cloud could continue it. */
  stays: string | null;
  /**
   * When a chat here last changed, if the workspace is idle and a message could
   * start it in the cloud. Null: something runs or waits here, or only this Mac
   * can run it.
   */
  quietSince: number | null;
  /** Its chats a message could start in the cloud: what the host must hold first. */
  chats: Thread[];
};

/** The chats of exactly this checkout: a sibling worktree of the same repo is another workspace. */
export function chatsIn(threads: Thread[], path: string): Thread[] {
  const key = normalizeWorktreePath(path);
  return threads.filter((t) => t.status !== 'archived' && t.worktreePath && normalizeWorktreePath(t.worktreePath) === key);
}

export function claimOf(
  workspace: MirroredWorkspace,
  threads: Thread[],
  facts: { ownTurn: (thread: Thread) => boolean; usedMacOnly: (threadId: string) => boolean; localModel: boolean },
): Claim {
  const chats = chatsIn(threads, workspace.path);
  const running = chats.filter((t) => t.status === 'running');
  let stays: string | null = null;
  if (!chats.some((t) => CLOUD_HARNESSES.has(t.agent))) stays = 'its agent does not run in the cloud yet';
  else if (running.some((t) => !CLOUD_HARNESSES.has(t.agent))) stays = 'a turn here uses an agent that does not run in the cloud yet';
  else if (running.some((t) => !facts.ownTurn(t))) stays = 'a turn here runs outside the Sideboard app';
  else if (running.some((t) => facts.usedMacOnly(t.id))) stays = 'a turn here is using a tool only this Mac has';
  else if (running.length > 0 && facts.localModel) stays = 'its model is served by this Mac';
  const idle = !stays && !facts.localModel && chats.every((t) => t.status !== 'running' && t.status !== 'queued' && !t.queue?.length);
  const quietSince = idle ? Math.max(0, ...chats.map((t) => Date.parse(t.updatedAt) || 0)) : null;
  return { id: workspace.id, path: workspace.path, running, stays, quietSince, chats: chats.filter((t) => CLOUD_HARNESSES.has(t.agent)) };
}

/**
 * Said of an idle workspace once the cloud holds its chats and sessions as they
 * are, and its files as they were after anything that happened in it
 * (`filesAt`). `off`: the person has not let them be copied.
 */
export function readyForAsk(claim: Claim, filesAt: number | 'off' | null | undefined): { ready?: true; noIdle?: true } {
  if (claim.quietSince === null) return {};
  if (filesAt === 'off') return { noIdle: true };
  return typeof filesAt === 'number' && filesAt >= claim.quietSince ? { ready: true } : {};
}
