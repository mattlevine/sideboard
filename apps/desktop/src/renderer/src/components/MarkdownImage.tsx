import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HOVER_CARD_ATTR } from '../lib/use-hover-intent';
import { useOverlayEscape } from '../lib/use-overlay-escape';
import {
  loadWorktreeImageDataUrl,
  worktreeImagePath,
} from '../lib/sideboard-file-image';

interface MarkdownImageProps {
  src: string;
  alt?: string;
  title?: string;
  className?: string;
  /** Worktree thread so worktree image paths can load as data URLs. */
  threadId?: string;
  /** Lets an absolute path inside the worktree load like a relative one. */
  worktreePath?: string;
  /** Linked badge images (PR descriptions) stay plain imgs without expand chrome. */
  expand?: boolean;
}

/**
 * Markdown image with optional Mermaid-style expand / fullscreen overlay.
 * Resolves worktree images (`sideboard://file/…` links, relative paths, absolute paths
 * inside the worktree) via readFile: none of those is a fetchable src in the renderer.
 * That read waits until the image is near the viewport, so a long transcript of
 * screenshots does not read every file on open.
 */
export function MarkdownImage({
  src,
  alt = '',
  title,
  className,
  threadId,
  worktreePath,
  expand = true,
}: MarkdownImageProps) {
  const filePath = worktreeImagePath(src, worktreePath);
  const worktreeFile = Boolean(filePath && threadId);
  const [resolvedSrc, setResolvedSrc] = useState(() => (worktreeFile ? '' : src));
  const [expanded, setExpanded] = useState(false);
  const [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver === 'undefined');
  const pendingRef = useRef<HTMLSpanElement>(null);
  const label = alt.trim() || 'Image';

  useEffect(() => {
    if (!worktreeFile || nearViewport) return;
    const el = pendingRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNearViewport(true);
          io.disconnect();
        }
      },
      { rootMargin: '400px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [worktreeFile, nearViewport]);

  useEffect(() => {
    if (!filePath || !threadId) {
      setResolvedSrc(src);
      return;
    }
    if (!nearViewport) return;
    let cancelled = false;
    setResolvedSrc('');
    void loadWorktreeImageDataUrl(threadId, filePath).then((url) => {
      if (!cancelled) setResolvedSrc(url ?? '');
    });
    return () => {
      cancelled = true;
    };
  }, [src, threadId, filePath, nearViewport]);

  if (!resolvedSrc) {
    // Observed until near the viewport; a missing file stays this invisible marker.
    return worktreeFile ? <span ref={pendingRef} className="md-image-pending" aria-hidden /> : null;
  }

  const image = (
    <img src={resolvedSrc} alt={alt} title={title} className={className} loading="lazy" />
  );

  if (!expand) {
    return image;
  }

  const overlay = expanded ? (
    <ImageOverlay label={label} onClose={() => setExpanded(false)}>
      <div className="md-image-dialog-body">{image}</div>
    </ImageOverlay>
  ) : null;

  return (
    <>
      {!expanded ? (
        <span className="md-image">
          <button
            type="button"
            className="md-image-expand"
            aria-label={`Expand ${label}`}
            title="Expand image"
            onClick={() => setExpanded(true)}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              aria-hidden
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9m5.25 11.25h-4.5m4.5 0v-4.5m0 4.5L15 15"
              />
            </svg>
          </button>
          {image}
        </span>
      ) : null}
      {overlay}
    </>
  );
}

/**
 * Full-size image dialog over the app (also ProofPanel's before/after compare).
 * Escape, a backdrop click, or Close dismisses it.
 */
export function ImageOverlay({
  label,
  onClose,
  className,
  children,
}: {
  label: string;
  onClose: () => void;
  className?: string;
  children: ReactNode;
}) {
  useOverlayEscape(true, onClose);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      className="md-image-overlay"
      {...{ [HOVER_CARD_ATTR]: '' }}
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={className ? `md-image-dialog ${className}` : 'md-image-dialog'}
        onClick={(e) => e.stopPropagation()}
      >
        <button type="button" className="md-image-close" onClick={onClose}>
          Close
        </button>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export default MarkdownImage;
