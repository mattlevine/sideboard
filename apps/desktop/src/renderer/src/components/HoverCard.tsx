import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { placeHoverCard } from '../lib/hover-intent';
import {
  HOVER_CARD_ATTR,
  focusedComposerRect,
  insideHoverCard,
  rectOf,
  useNestedHoverLeave,
} from '../lib/use-hover-intent';

/**
 * Portal card anchored to a trigger element. Placement keeps it on screen and
 * off the focused composer. Esc and an outside press dismiss it.
 *
 * A card can open another hover card from inside it (tool details from the
 * transcript in a chat card). That card is portaled, so reaching it fires
 * mouseleave here: the leave waits until the pointer is over neither card, and
 * a press inside it is not an outside press.
 */
export function HoverCard({
  anchor,
  prefer,
  width,
  className = '',
  label,
  onEnter,
  onLeave,
  onDismiss,
  children,
}: {
  anchor: HTMLElement;
  prefer: 'below' | 'right';
  width: number;
  className?: string;
  label: string;
  onEnter: () => void;
  onLeave: () => void;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden', width });
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  const enterRef = useRef(onEnter);
  enterRef.current = onEnter;
  const nested = useNestedHoverLeave(onLeave, () => anchor);

  // Native enter/leave, not React's: React walks the component tree, so an
  // image overlay portaled from inside this card counts as "inside" and the
  // card never hears the leave — it would stay open after the overlay closes.
  // On the DOM the overlay is outside the card, so the nested-leave watch runs.
  useEffect(() => {
    const card = ref.current;
    if (!card) return;
    const enter = () => {
      nested.cancel();
      enterRef.current();
    };
    card.addEventListener('mouseenter', enter);
    card.addEventListener('mouseleave', nested.onMouseLeave);
    return () => {
      card.removeEventListener('mouseenter', enter);
      card.removeEventListener('mouseleave', nested.onMouseLeave);
    };
  }, [nested.cancel, nested.onMouseLeave]);

  useLayoutEffect(() => {
    const place = () => {
      const card = ref.current;
      if (!card) return;
      if (!anchor.isConnected) {
        dismissRef.current();
        return;
      }
      const out = placeHoverCard({
        anchor: rectOf(anchor),
        size: { width, height: card.scrollHeight },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        prefer,
        avoid: focusedComposerRect(),
      });
      setStyle({ top: out.top, left: out.left, width, maxHeight: out.maxHeight, visibility: 'visible' });
    };
    place();
    const raf = requestAnimationFrame(place);
    // The reply lands after the hover fetch; re-place when the card grows.
    const grow = new ResizeObserver(place);
    if (ref.current?.firstElementChild) grow.observe(ref.current.firstElementChild);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      cancelAnimationFrame(raf);
      grow.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchor, prefer, width]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      dismissRef.current();
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.contains(t) || insideHoverCard(t)) return;
      dismissRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, [anchor]);

  return createPortal(
    <div
      ref={ref}
      {...{ [HOVER_CARD_ATTR]: '' }}
      className={`hover-card ${className}`.trim()}
      role="dialog"
      aria-label={label}
      style={style}
      onFocus={onEnter}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onLeave();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
