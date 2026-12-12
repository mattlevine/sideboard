import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { EvidencePair, EvidenceShot } from '@sideboard-ai/core';
import { relativeAge } from '../lib/chat-preview-model';
import { loadWorktreeImageDataUrl } from '../lib/sideboard-file-image';
import { HOVER_CARD_ATTR } from '../lib/use-hover-intent';
import { useOverlayEscape } from '../lib/use-overlay-escape';
import { MarkdownImage } from './MarkdownImage';

/** `review-tab` → `Review tab`. */
export function proofLabel(label: string): string {
  const words = label.replace(/-+/g, ' ').trim();
  if (!words) return 'Window';
  return words[0].toUpperCase() + words.slice(1);
}

type Side = 'Before' | 'After';

function ProofShot({
  side,
  shot,
  threadId,
  label,
  onCompare,
}: {
  side: Side;
  shot: EvidenceShot | null;
  threadId: string;
  label: string;
  onCompare: () => void;
}) {
  return (
    <figure className={`proof-shot${shot ? '' : ' is-missing'}`}>
      <figcaption className="proof-shot-side">{side}</figcaption>
      {shot ? (
        <button
          type="button"
          className="proof-shot-open"
          title={`Compare ${label} before and after`}
          onClick={onCompare}
        >
          <MarkdownImage
            src={shot.path}
            alt={`${label}, ${side.toLowerCase()}`}
            threadId={threadId}
            expand={false}
          />
        </button>
      ) : (
        <div className="proof-shot-empty">Not captured yet</div>
      )}
    </figure>
  );
}

function CompareImage({ shot, threadId, alt }: { shot: EvidenceShot | null; threadId: string; alt: string }) {
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!shot) return;
    let cancelled = false;
    void loadWorktreeImageDataUrl(threadId, shot.path).then((url) => {
      if (!cancelled) setSrc(url ?? '');
    });
    return () => {
      cancelled = true;
    };
  }, [shot, threadId]);
  if (!shot) return <div className="proof-shot-empty">Not captured yet</div>;
  return src ? <img src={src} alt={alt} /> : <div className="proof-compare-loading" aria-hidden />;
}

/** The pair at full width, side by side, so a small change is visible. */
function ProofCompare({
  pair,
  label,
  threadId,
  onClose,
}: {
  pair: EvidencePair;
  label: string;
  threadId: string;
  onClose: () => void;
}) {
  useOverlayEscape(true, onClose);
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
        aria-label={`${label}, before and after`}
        className="md-image-dialog proof-compare"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="proof-compare-head">
          <span className="proof-pair-label">{label}</span>
          <button type="button" className="md-image-close" onClick={onClose}>
            Close
          </button>
        </header>
        <div className="proof-compare-grid">
          {(['Before', 'After'] as const).map((side) => (
            <figure key={side} className="proof-shot">
              <figcaption className="proof-shot-side">{side}</figcaption>
              <CompareImage
                shot={side === 'Before' ? pair.before : pair.after}
                threadId={threadId}
                alt={`${label}, ${side.toLowerCase()}`}
              />
            </figure>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Before/after captures of the window under test (`computer_use` capture), newest pair
 * first. Images load from the worktree through `readFile`, like chat images. A click
 * opens the pair large, side by side. Nothing here leaves the Mac.
 */
export function ProofPanel({
  pairs,
  threadId,
  now = Date.now(),
}: {
  pairs: EvidencePair[];
  threadId: string;
  now?: number;
}) {
  const [comparing, setComparing] = useState<EvidencePair | null>(null);
  if (pairs.length === 0) {
    return (
      <div className="empty proof-empty">
        <p>No before and after captures yet</p>
        <span className="thread-meta">
          On a UI change, the agent captures the app window before it edits and after the
          change runs. Each pair shows here.
        </span>
      </div>
    );
  }
  return (
    <div className="proof-panel">
      {pairs.map((pair) => {
        const label = proofLabel(pair.label);
        const compare = () => setComparing(pair);
        return (
          <section
            key={`${pair.label}-${pair.before?.at ?? pair.after?.at ?? pair.at}`}
            className="proof-pair"
          >
            <header className="proof-pair-head">
              <span className="proof-pair-label">{label}</span>
              <span className="proof-pair-age">
                {relativeAge(new Date(pair.at).toISOString(), now)}
              </span>
              <button type="button" className="proof-pair-compare" onClick={compare}>
                Compare
              </button>
            </header>
            <div className="proof-pair-grid">
              <ProofShot side="Before" shot={pair.before} threadId={threadId} label={label} onCompare={compare} />
              <ProofShot side="After" shot={pair.after} threadId={threadId} label={label} onCompare={compare} />
            </div>
          </section>
        );
      })}
      {comparing ? (
        <ProofCompare
          pair={comparing}
          label={proofLabel(comparing.label)}
          threadId={threadId}
          onClose={() => setComparing(null)}
        />
      ) : null}
    </div>
  );
}
