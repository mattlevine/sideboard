/**
 * The paths a prompt names, against the registered projects: which project to
 * suggest, and what a run in the person's cloud would not have.
 */
export type AutomationProjectChoice = { path: string; name: string };

/** An absolute or `~` path under a home folder. A space ends it. */
const NAMED_PATH = /(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/[^\s'"`()<>[\]{},;:|]+/g;

const fromHome = (path: string) => path.replace(/^\/(?:Users|home)\/[^/]+/, '~').replace(/\/+$/, '');

export function pathsNamedIn(prompt: string): string[] {
  return (prompt.match(NAMED_PATH) ?? []).map((p) => p.replace(/[.!?]+$/, ''));
}

const isInside = (path: string, project: string) => {
  const at = fromHome(path);
  const root = fromHome(project);
  return at === root || at.startsWith(`${root}/`);
};

/** The innermost project the first such path is in, or ''. */
export function projectNamedIn(prompt: string, projects: readonly AutomationProjectChoice[]): string {
  for (const path of pathsNamedIn(prompt)) {
    const holding = projects.filter((p) => isInside(path, p.path)).sort((a, b) => b.path.length - a.path.length);
    if (holding[0]) return holding[0].path;
  }
  return '';
}

/** The first named path the cloud's checkout of `project` would not hold. */
export function pathOutsideProject(prompt: string, project: string): string | null {
  return pathsNamedIn(prompt).find((path) => !isInside(path, project)) ?? null;
}
