/**
 * The project of a prompt automation: what the person's cloud checks out when
 * it runs it (docs/system/cloud-automations-prompts.md). It changes nothing
 * about the run on this Mac.
 */
import { isGlobalRepoPath } from './global-workspace.js';
import type { ScheduledTask } from './schedule-types.js';
import type { ScheduleWhen } from './schedule-when.js';
import { listWorkspaces, sameWorkspacePath } from './workspaces.js';

export const SCHEDULE_PROJECT_CHAT_ERROR = 'An automation that continues a chat uses that chat’s project.';

/** A registered project's path, from its path or name. Empty or `none` is null. */
export function resolveScheduleProject(raw: string | null | undefined): string | null {
  const value = raw?.trim() ?? '';
  if (!value || value.toLowerCase() === 'none') return null;
  const projects = listWorkspaces();
  const byPath = projects.find((p) => p.path === value) ?? projects.find((p) => sameWorkspacePath(p.path, value));
  if (byPath) return byPath.path;
  const named = projects.filter((p) => p.name.toLowerCase() === value.toLowerCase());
  if (named.length === 1) return named[0]!.path;
  const known = projects.map((p) => p.name).join(', ') || 'none yet';
  throw new Error(
    named.length > 1
      ? `More than one project is named ${value}. Give its path.`
      : `Not a project on this Mac: ${value}. Projects: ${known}.`,
  );
}

/**
 * What a create or an update stores. `raw` undefined keeps `prev`, without
 * looking it up again: a project removed since does not block other edits.
 */
export function scheduleProjectFor(
  task: { when: ScheduleWhen; threadId?: string | null },
  raw: string | null | undefined,
  prev: string | null,
): string | null {
  // A ticket-assigned one takes the ticket's project.
  if (task.when.kind === 'ticket-assigned') return null;
  if (task.threadId?.trim()) {
    if (raw?.trim() && raw.trim().toLowerCase() !== 'none') throw new Error(SCHEDULE_PROJECT_CHAT_ERROR);
    return null;
  }
  if (raw === undefined) return prev;
  return raw !== null && raw === prev ? prev : resolveScheduleProject(raw);
}

/** The project a cloud run would check out: the chat's for a chat target, else the one picked. */
export function scheduleProjectPath(
  task: Pick<ScheduledTask, 'threadId' | 'projectPath'>,
  findChat: (id: string) => { repoPath: string } | null,
): string | null {
  if (!task.threadId) return task.projectPath;
  const repoPath = findChat(task.threadId)?.repoPath?.trim();
  return repoPath && !isGlobalRepoPath(repoPath) ? repoPath : null;
}
