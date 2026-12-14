import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { resolveProjectOutboundPolicy } from '../store/app-settings.js';
import type { OutboundPolicy } from '../store/outbound-autonomy.js';

/** True when this worktree has the announce-on-x skill. Node-only; the renderer must not import it. */
export function announceSkillPresent(worktreePath: string | null | undefined): boolean {
  const root = worktreePath?.trim();
  return !!root && existsSync(join(root, '.claude/skills/announce-on-x/SKILL.md'));
}

/**
 * What `expandCanonicalGitRequest` needs to word the announce after a merge:
 * whether this worktree has the skill, and the project's announce setting. The
 * setting is read only when the prompt is a default-branch merge.
 */
export function announceMergeOptions(
  worktreePath: string | null | undefined,
  repoPath: string | null | undefined,
): { hasAnnounceSkill: boolean; announcePolicy: () => OutboundPolicy } {
  return {
    hasAnnounceSkill: announceSkillPresent(worktreePath),
    announcePolicy: () => resolveProjectOutboundPolicy('announce', repoPath),
  };
}
