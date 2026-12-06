import { useMemo } from 'react';
import type { MessagePart } from '@sideboard-ai/core';
import { toolImagePaths } from '@sideboard/tool-images';
import { MarkdownImage } from './MarkdownImage';

/** The rule lives in core so the phone transcript shows the same images. */
export { inlineImagePaths, toolImagePaths } from '@sideboard/tool-images';

/**
 * Images a tool read or wrote this turn (a screenshot, a generated PNG), as thumbnails under
 * the tool chips — the chip alone is only a filename. Expand opens the image full size.
 * Only worktree files load, and only once scrolled near the viewport (`MarkdownImage`).
 */
export function ToolImageThumbs({
  parts,
  threadId,
  worktreePath,
  markdown,
}: {
  parts: MessagePart[];
  threadId: string;
  worktreePath?: string;
  /** Reply text; images it already draws inline are skipped. */
  markdown?: string;
}) {
  const paths = useMemo(
    () => toolImagePaths(parts, worktreePath, markdown),
    [parts, worktreePath, markdown],
  );
  if (paths.length === 0) return null;
  return (
    <div className="tool-image-thumbs">
      {paths.map((rel) => (
        <MarkdownImage
          key={rel}
          src={rel}
          alt={rel.split('/').pop() ?? rel}
          title={rel}
          threadId={threadId}
          worktreePath={worktreePath}
        />
      ))}
    </div>
  );
}
