import { useMemo } from 'react';
import type { MessagePart } from '@sideboard-ai/core';
import { worktreeImagePath } from '../lib/sideboard-file-image';
import { MarkdownImage } from './MarkdownImage';

const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?/g;

/** Worktree-relative paths of the images a reply already draws inline (`![…](path)`). */
export function inlineImagePaths(markdown: string, worktreePath?: string): Set<string> {
  const out = new Set<string>();
  for (const m of markdown.matchAll(MARKDOWN_IMAGE)) {
    const rel = worktreeImagePath(m[1] ?? '', worktreePath);
    if (rel) out.add(rel);
  }
  return out;
}

/**
 * Worktree-relative image paths a finished tool read or wrote, in order, once each.
 * Skips an image the reply already draws inline (text parts or `markdown`), so it is not shown twice.
 */
export function toolImagePaths(
  parts: MessagePart[],
  worktreePath?: string,
  markdown = '',
): string[] {
  const prose = [markdown, ...parts.map((p) => (p.type === 'text' ? p.text : ''))].join('\n');
  const inline = inlineImagePaths(prose, worktreePath);
  const seen = new Set<string>();
  for (const p of parts) {
    if (p.type !== 'tool' || !p.filePath || p.status === 'error' || p.status === 'running') continue;
    const rel = worktreeImagePath(p.filePath, worktreePath);
    if (rel && !inline.has(rel)) seen.add(rel);
  }
  return [...seen];
}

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
