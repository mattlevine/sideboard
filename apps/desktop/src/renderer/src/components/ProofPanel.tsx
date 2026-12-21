import { useState } from 'react';
import type { CompletionCheck, EvidencePair, EvidenceShot } from '@sideboard-ai/core';
import { relativeAge } from '../lib/chat-preview-model';
import { ImageOverlay, MarkdownImage } from './MarkdownImage';

/** `review-tab` → `Review tab`. */
export function proofLabel(label: string): string {
  const words = label.replace(/-+/g, ' ').trim();
  if (!words) return 'Window';
  return words[0].toUpperCase() + words.slice(1);
}

const SIDES = [
  ['Before', 'before'],
  ['After', 'after'],
] as const;

/** One side of a pair. With `onCompare` it is a thumbnail button that opens the pair large. */
function ProofShot({
  side,
  shot,
  threadId,
  label,
  onCompare,
}: {
  side: string;
  shot: EvidenceShot | null;
  threadId: string;
  label: string;
  onCompare?: () => void;
}) {
  const image = shot ? (
    <MarkdownImage
      src={shot.path}
      alt={`${label}, ${side.toLowerCase()}`}
      threadId={threadId}
      expand={false}
    />
  ) : null;
  return (
    <figure className={`proof-shot${shot ? '' : ' is-missing'}`}>
      <figcaption className="proof-shot-side">{side}</figcaption>
      {!image ? (
        <div className="proof-shot-empty">Not captured yet</div>
      ) : onCompare ? (
        <button
          type="button"
          className="proof-shot-open"
          title={`Compare ${label} before and after`}
          onClick={onCompare}
        >
          {image}
        </button>
      ) : (
        image
      )}
    </figure>
  );
}

type CheckTone = 'pending' | 'ok' | 'warn' | 'err';

/** Title, tone, and one line on what happens next, per check status. */
export function completionCheckSummary(check: CompletionCheck): {
  title: string;
  tone: CheckTone;
  note: string | null;
} {
  const against = check.criteria === 'goal' ? 'Goal' : 'Done-when';
  const of = `${check.sendBacks} of ${check.sendBackLimit}`;
  switch (check.status) {
    case 'checking':
      return {
        title: `Checking the PR against its ${against}`,
        tone: 'pending',
        note: check.sendBacks > 0 ? `After send-back ${of}.` : null,
      };
    case 'met':
      return { title: `${against} met`, tone: 'ok', note: null };
    case 'sent_back':
      return {
        title: `${against} not met`,
        tone: 'warn',
        note: `Sent back to the worker (${of}). Checked again when that turn ends.`,
      };
    case 'limit':
      return {
        title: `${against} not met`,
        tone: 'err',
        note: `Sent back ${of}. Left for you.`,
      };
    case 'error':
      return { title: 'Completion check did not run', tone: 'err', note: check.error ?? null };
  }
}

/** The PR's completion check against the workspace brief: verdict, misses, attempts. */
export function CompletionVerdict({ check, now }: { check: CompletionCheck; now: number }) {
  const { title, tone, note } = completionCheckSummary(check);
  const meta = [
    check.checker && check.status !== 'error' ? `Checked by ${check.checker}` : null,
    check.attempts > 0 ? `${check.attempts} ${check.attempts === 1 ? 'check' : 'checks'}` : null,
    check.status === 'met' && check.sendBacks > 0
      ? `${check.sendBacks} ${check.sendBacks === 1 ? 'send-back' : 'send-backs'}`
      : null,
  ].filter(Boolean);
  const misses = check.status === 'met' ? [] : check.misses;
  return (
    <section className={`proof-check is-${tone}`} aria-label="Completion check">
      <header className="proof-check-head">
        <span className="proof-check-dot" aria-hidden="true" />
        <span className="proof-check-title">{title}</span>
        <span className="proof-pair-age">{relativeAge(check.at, now)}</span>
      </header>
      {note ? <p className="proof-check-note">{note}</p> : null}
      {misses.length > 0 ? (
        <ul className="proof-check-misses">
          {misses.map((miss, i) => (
            <li key={i}>{miss}</li>
          ))}
        </ul>
      ) : null}
      {meta.length > 0 ? <p className="proof-check-meta">{meta.join(' · ')}</p> : null}
    </section>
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
  check = null,
  now = Date.now(),
}: {
  pairs: EvidencePair[];
  threadId: string;
  /** The PR's completion check, when the workspace has a brief and a PR. */
  check?: CompletionCheck | null;
  now?: number;
}) {
  const [comparing, setComparing] = useState<EvidencePair | null>(null);
  if (pairs.length === 0 && !check) {
    return (
      <div className="empty changes-git-empty proof-empty">
        <p>No before and after captures yet</p>
        <span className="thread-meta">
          On a UI change, the agent captures the app window before it edits and after the
          change runs. Each pair shows here.
        </span>
      </div>
    );
  }
  const compareLabel = comparing ? proofLabel(comparing.label) : '';
  return (
    <div className="proof-panel">
      {check ? <CompletionVerdict check={check} now={now} /> : null}
      {check && pairs.length === 0 ? (
        <p className="proof-check-captures">No before and after captures</p>
      ) : null}
      {pairs.map((pair) => {
        const label = proofLabel(pair.label);
        const compare = () => setComparing(pair);
        return (
          <section key={(pair.before ?? pair.after)?.path} className="proof-pair">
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
              {SIDES.map(([side, key]) => (
                <ProofShot
                  key={key}
                  side={side}
                  shot={pair[key]}
                  threadId={threadId}
                  label={label}
                  onCompare={compare}
                />
              ))}
            </div>
          </section>
        );
      })}
      {comparing ? (
        <ImageOverlay
          label={`${compareLabel}, before and after`}
          className="proof-compare"
          onClose={() => setComparing(null)}
        >
          <header className="proof-compare-head">
            <span className="proof-pair-label">{compareLabel}</span>
          </header>
          <div className="proof-compare-grid">
            {SIDES.map(([side, key]) => (
              <ProofShot
                key={key}
                side={side}
                shot={comparing[key]}
                threadId={threadId}
                label={compareLabel}
              />
            ))}
          </div>
        </ImageOverlay>
      ) : null}
    </div>
  );
}
