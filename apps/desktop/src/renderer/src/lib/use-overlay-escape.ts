import { useEffect, useRef } from 'react';

/**
 * Esc closes an expanded image / diagram overlay and nothing else. Window
 * capture runs before the hover card's document listener and the chat search
 * bar's window listener, so one Esc does not also close the card behind the
 * overlay or the search bar.
 */
export function useOverlayEscape(open: boolean, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
}
