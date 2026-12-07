import { useEffect, useMemo, useState } from 'react';
import type { MessagePart } from '@sideboard-ai/core';
// One rule in core, shared with the phone transcript.
import { toolImagePaths } from '@sideboard/tool-images';
import { MarkdownImage } from './MarkdownImage';

/**
 * Images a tool read or wrote this turn (a screenshot, a generated PNG), as thumbnails under
 * the tool chips — the chip alone is only a filename. Expand opens the image full size.
 * Only worktree files load, and only once scrolled near the viewport (`MarkdownImage`).
 */
export function ToolImageThumbs({
  parts,
  paths: given,
  threadId,
  worktreePath,
  markdown,
}: {
  parts?: MessagePart[];
  /** Already-computed worktree paths (the Needs you card); skips `parts`. */
  paths?: string[];
  threadId: string;
  worktreePath?: string;
  /** Reply text; images it already draws inline are skipped. */
  markdown?: string;
}) {
  const paths = useMemo(
    () => given ?? toolImagePaths(parts, worktreePath, markdown),
    [given, parts, worktreePath, markdown],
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

/**
 * The latest screenshot for a Needs you card: the last image a tool touched in the chat's
 * latest turn. The host sends only the path (`getChatTurnImage`); the bytes load through
 * `readFile` like any chat image. Draws nothing when that turn touched no image.
 * `refreshKey` re-asks when the chat moves on (a new block or turn). Callers key it by chat.
 */
export function ChatTurnImage({ chatId, refreshKey }: { chatId: string; refreshKey?: string }) {
  const [image, setImage] = useState<{ path: string; missing?: boolean } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void window.sideboard
      .getChatTurnImage(chatId)
      .then((next) => {
        if (!cancelled) setImage(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [chatId, refreshKey]);
  if (!image) return null;
  if (image.missing) return <p className="needs-you-detail">Image no longer on this Mac</p>;
  return <ToolImageThumbs paths={[image.path]} threadId={chatId} />;
}
