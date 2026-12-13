import { statSync } from 'node:fs';
import { resolveRepoRoot } from '../git/worktree.js';
import { listWorkspaces, sameWorkspacePath } from '../store/workspaces.js';

const NEXT_STEP = 'Call list_projects for each project\'s path (pass it as repoPath), or add_project to register a git repo.';

type ToolError = { content: Array<{ type: 'text'; text: string }>; isError: true };

export type RepoPathCheck = { ok: true; root: string } | { ok: false; result: ToolError };

function refuse(text: string): RepoPathCheck {
  return { ok: false, result: { content: [{ type: 'text', text: `${text} ${NEXT_STEP}` }], isError: true } };
}

/**
 * Check a `repoPath` an agent passed before a tool uses it. A folder that does
 * not exist used to resolve to this process's cwd (`git/run.ts` reports a
 * process that never started as exit 0), so a typo returned another repo's
 * branches and PRs or registered the wrong folder; a non-git folder failed with
 * a raw git error. A file path is refused the same way as a missing folder.
 * Callers pass the returned `root` on, never the raw string (a trailing space
 * would otherwise reach git as-is). `registered` also requires a Sideboard
 * project (or a worktree of one); only add_project passes false.
 */
export async function checkRepoPath(repoPath: string, opts: { registered: boolean }): Promise<RepoPathCheck> {
  const path = repoPath.trim();
  if (!path) return refuse('repoPath is empty.');
  let isDir = false;
  try {
    isDir = statSync(path).isDirectory();
  } catch {
    /* missing: refused below */
  }
  if (!isDir) return refuse(`No folder at ${path}.`);
  let root: string;
  try {
    root = await resolveRepoRoot(path);
  } catch {
    return refuse(`${path} is not a git repo.`);
  }
  if (!opts.registered) return { ok: true, root };
  // The project's stored path (what list_projects prints), so path filters match thread records exactly.
  const project = listWorkspaces().find((w) => sameWorkspacePath(w.path, root));
  if (!project) return refuse(`${path} is not a Sideboard project.`);
  return { ok: true, root: project.path };
}
