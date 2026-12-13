/**
 * The rows of a Mac `sidebar` push, as the phone keeps them: rows without an
 * id or name dropped, PR badges checked, and whether this Mac has a Lead
 * (`leadSupported`; a Mac before the phone Lead row never sends it).
 */
import { phonePrBadge, type PhoneChat } from './phone-chrome';
import type { PhoneProject } from './phone-agents';

export function phoneSidebarPayload(control: { orchestration?: unknown; projects?: unknown; leadSupported?: unknown }): {
  orchestration: PhoneChat[];
  projects: PhoneProject[];
  leadSupported: boolean;
} {
  const orchestration = Array.isArray(control.orchestration)
    ? (control.orchestration as PhoneChat[]).filter((row) => row?.id && row.title)
    : [];
  const projects = Array.isArray(control.projects)
    ? (control.projects as PhoneProject[])
        .filter((project) => project?.name && Array.isArray(project.worktrees))
        .map((project) => ({
          ...project,
          worktrees: project.worktrees.map((worktree) => ({ ...worktree, badge: phonePrBadge(worktree?.badge) })),
        }))
    : [];
  return { orchestration, projects, leadSupported: control.leadSupported === true };
}
