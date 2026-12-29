import {
  isKnownDirectoryPath,
  toWorktreeRelativePath,
  type FilePathLink,
} from './file-path-link';

export type OpenWorktreeFileOpts = {
  startLine?: number;
  endLine?: number;
};

type PathKind = 'file' | 'dir' | 'missing';

/** A first folder that says a path written without its `/` was meant as absolute. */
const MAC_ROOT_RE = /^(Users|home|Volumes|private|tmp|var)\//;

/**
 * Open a file in the editor, or focus a folder in the right-sidebar file tree.
 * A link outside the chat's folder opens read-only by its absolute path. A link
 * that cannot be shown still opens a tab, so the viewer says why.
 */
export async function openWorktreePathLink(opts: {
  link: FilePathLink;
  threadId?: string;
  worktreePath?: string;
  knownFilePaths?: string[];
  onOpenFile?: (path: string, fileOpts?: OpenWorktreeFileOpts) => void;
  onRevealDirectory?: (path: string) => void;
}): Promise<void> {
  const { link, threadId, worktreePath, knownFilePaths, onOpenFile, onRevealDirectory } =
    opts;
  // Null: outside the chat's folder.
  let rel =
    toWorktreeRelativePath(link.path, worktreePath) ??
    (link.path.startsWith('/') ? null : link.path);
  if (rel === '.') {
    onRevealDirectory?.('.');
    return;
  }
  if (!threadId) return;

  const open = (path: string) =>
    onOpenFile?.(
      path,
      link.startLine != null
        ? { startLine: link.startLine, endLine: link.endLine }
        : undefined,
    );

  let kind: PathKind = 'missing';
  if (rel != null) {
    try {
      kind = await window.sideboard.statPath(threadId, rel);
    } catch {
      if (isKnownDirectoryPath(rel, knownFilePaths)) onRevealDirectory?.(rel);
      else open(rel);
      return;
    }
  }

  // Only a path that really came without its slash gets one back: `/…/wt/tmp/a`
  // missing from the folder is not `/tmp/a`.
  const slashless = link.orAbsolute && !link.path.startsWith('/');
  const absolute = rel == null ? link.path : slashless ? `/${rel}` : null;
  if (kind === 'missing' && absolute?.startsWith('/')) {
    const inside = toWorktreeRelativePath(absolute, worktreePath);
    if (inside != null) {
      rel = inside;
      kind = await window.sideboard.statPath(threadId, inside).catch(() => 'missing' as const);
    } else {
      const outside = await window.sideboard
        .statOutsideFile(absolute)
        .catch(() => 'missing' as const);
      // Outside has no file tree: the viewer opens it, or says it is a folder.
      if (outside !== 'missing' || rel == null || MAC_ROOT_RE.test(rel)) {
        open(absolute);
        return;
      }
    }
  }

  const target = rel ?? link.path;
  if (kind !== 'file') {
    const directory = kind === 'dir' || isKnownDirectoryPath(target, knownFilePaths);
    if (directory && onRevealDirectory) {
      onRevealDirectory(target);
      return;
    }
  }
  open(target);
}
