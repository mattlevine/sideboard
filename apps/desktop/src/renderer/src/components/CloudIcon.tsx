import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CloudGlyph } from '@sideboard/cloud-glyphs';
import { CloudGlyphIcon } from './Icons';

/** One thing to say about the cloud by the composer (docs/system/self-hosted-cloud.md §25.3). */
export type CloudBadge = {
  key: string;
  icon: CloudGlyph;
  /** The state in a few words: the icon's accessible name. */
  label: string;
  /** The person has something to do or look at: the icon is colored and dotted. */
  needsYou?: boolean;
  /** The whole sentence, in the tooltip and the popover. */
  text: ReactNode;
  /** What can be done about it, in the popover. */
  actions?: ReactNode;
};

/**
 * A cloud state as a small icon: the sentence on hover or keyboard focus, and
 * on a click a popover that stays, with whatever can be done.
 */
export function CloudIcon({ badge }: { badge: CloudBadge }) {
  const { icon, label, needsYou, text, actions } = badge;
  const [open, setOpen] = useState(false);
  // Kept once opened: a button that is busy, or what it answered, must not be lost to closing.
  const [opened, setOpened] = useState(false);
  const tip = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    (popover.current?.querySelector('button') ?? popover.current)?.focus();
    const outside = (e: MouseEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', outside, true);
    return () => document.removeEventListener('mousedown', outside, true);
  }, [open]);

  return (
    <div
      ref={wrap}
      className={`cloud-icon-wrap${open ? ' open' : ''}`}
      // The composer box takes a click as one in its text field.
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
      onBlur={(e) => {
        // Tabbed away. A button that disabled itself names nothing, and stays.
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <button
        ref={trigger}
        type="button"
        className={`cloud-icon is-${icon}${needsYou ? ' needs-you' : ''}`}
        aria-label={needsYou ? `${label}, needs you` : label}
        aria-describedby={tip}
        aria-haspopup="dialog"
        aria-expanded={open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setOpened(true);
          setOpen((was) => !was);
        }}
      >
        <CloudGlyphIcon glyph={icon} size={16} />
      </button>
      <span id={tip} className="cloud-icon-tip" role="tooltip">
        {text}
      </span>
      {opened ? (
        <div ref={popover} className="cloud-icon-popover" role="dialog" aria-label={label} tabIndex={-1} hidden={!open}>
          {/* Scrolls by itself, so what can be done stays in view under a long list of files. */}
          <div className="cloud-icon-popover-text" tabIndex={0}>
            {text}
          </div>
          {actions ? <div className="cloud-icon-actions">{actions}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

export function CloudIcons({ badges }: { badges: readonly CloudBadge[] }) {
  return (
    <>
      {badges.map((badge) => (
        <CloudIcon key={badge.key} badge={badge} />
      ))}
    </>
  );
}
