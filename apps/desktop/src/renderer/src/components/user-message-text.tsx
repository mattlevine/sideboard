import { MarkdownMessage } from './MarkdownMessage';
import { type FilePathLink } from '../lib/file-path-link';
import { openWorktreePathLink } from '../lib/reveal-worktree-path';

const FENCE = /^\s*(`{3,}|~{3,})/;

/**
 * Keep typed single newlines as markdown hard breaks. Fenced code (``` or ~~~)
 * stays byte-for-byte: trailing spaces there would break a copied command that
 * ends a line with a `\` continuation.
 */
export function userTextToMarkdown(text: string): string {
  const lines = text.split('\n');
  let fence: string | null = null;
  return lines
    .map((line, i) => {
      const marker = FENCE.exec(line)?.[1];
      if (fence) {
        // A closing fence is the same character, at least as long, with nothing after it.
        if (marker && marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length)) fence = null;
        return line;
      }
      if (marker) {
        fence = marker;
        return line;
      }
      const next = lines[i + 1];
      return line && next !== undefined && next !== '' ? `${line}  ` : line;
    })
    .join('\n');
}

export function UserMessageText({
  text,
  threadId,
  worktreePath,
  knownFilePaths,
  onOpenFile,
  onRevealDirectory,
  onThreadLinkClick,
  onArtifactLinkClick,
}: {
  text: string;
  threadId?: string;
  worktreePath?: string;
  knownFilePaths?: string[];
  onOpenFile?: (path: string, opts?: { startLine?: number; endLine?: number }) => void;
  onRevealDirectory?: (path: string) => void;
  onThreadLinkClick?: (threadRef: string) => void;
  onArtifactLinkClick?: (ref: string) => void;
}) {
  const onFileReferenceClick =
    onOpenFile || onRevealDirectory
      ? (link: FilePathLink) => {
          void openWorktreePathLink({
            link,
            threadId,
            worktreePath,
            knownFilePaths,
            onOpenFile,
            onRevealDirectory,
          });
        }
      : undefined;
  return (
    <div className="msg-body msg-body-md" data-chat-text="">
      <MarkdownMessage
        text={userTextToMarkdown(text)}
        knownFilePaths={knownFilePaths}
        worktreePath={worktreePath}
        threadId={threadId}
        onFileReferenceClick={onFileReferenceClick}
        onThreadLinkClick={onThreadLinkClick}
        onArtifactLinkClick={onArtifactLinkClick}
      />
    </div>
  );
}
