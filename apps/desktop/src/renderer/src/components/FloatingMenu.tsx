import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { HOVER_CARD_ATTR } from '../lib/use-hover-intent';

/** Menus sit at 10000. */
const MENU_Z = 10000;
/**
 * A hover-opened menu (tool details) can open from a transcript inside a chat or
 * workspace hover card (10050–10060), so it paints above those.
 */
const HOVER_MENU_Z = 10070;

interface Props {
  open: boolean;
  onClose: () => void;
  /** Element to anchor against (button or wrapper). */
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  /** Pinned below the scrollable body (e.g. Brightsy + Permissions). */
  footer?: ReactNode;
  className?: string;
  /** Prefer aligning menu's left edge to anchor left (default). */
  align?: 'left' | 'right';
  /** Force direction, or auto-flip based on available space. */
  placement?: 'auto' | 'up' | 'down';
  minWidth?: number;
  /** Cap menu height (e.g. tool inspector should not eat the whole viewport). */
  maxMenuHeight?: number;
  /** Hover-opened menus (tool details) stay open while the pointer is inside. */
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

export function FloatingMenu({
  open,
  onClose,
  anchorRef,
  children,
  footer,
  className = '',
  align = 'left',
  placement = 'auto',
  minWidth = 200,
  maxMenuHeight,
  onMouseEnter,
  onMouseLeave,
}: Props) {
  const menuRef = useRef<HTMLDivElement>(null);
  const hasFooter = Boolean(footer);
  const zIndex = onMouseEnter ? HOVER_MENU_Z : MENU_Z;
  const [style, setStyle] = useState<CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
    zIndex,
  });

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current;
    if (!anchor) return;

    const place = () => {
      const menu = menuRef.current;
      if (!menu) return;

      const r = anchor.getBoundingClientRect();
      const pad = 8;
      const gap = 6;

      // Temporarily unconstrain to measure natural size
      menu.style.maxHeight = 'none';
      menu.style.height = 'auto';
      const scrollEl = menu.querySelector('.floating-menu-scroll') as HTMLElement | null;
      if (scrollEl) {
        scrollEl.style.maxHeight = 'none';
        scrollEl.style.overflow = 'visible';
      }
      const naturalH = Math.max(menu.scrollHeight, 1);
      const naturalW = Math.max(menu.offsetWidth, minWidth);

      const spaceBelow = window.innerHeight - r.bottom - pad;
      const spaceAbove = r.top - pad;

      let openUp: boolean;
      if (placement === 'up') openUp = true;
      else if (placement === 'down') openUp = false;
      else if (naturalH <= spaceBelow - gap) openUp = false;
      else if (naturalH <= spaceAbove - gap) openUp = true;
      else openUp = spaceAbove > spaceBelow;

      const spaceCap = Math.max(120, openUp ? spaceAbove - gap : spaceBelow - gap);
      const hardCap =
        typeof maxMenuHeight === 'number' && Number.isFinite(maxMenuHeight)
          ? Math.max(120, maxMenuHeight)
          : Number.POSITIVE_INFINITY;
      const maxH = Math.min(spaceCap, hardCap);
      const height = Math.min(naturalH, maxH);

      let left = align === 'right' ? r.right - naturalW : r.left;
      left = Math.max(pad, Math.min(left, window.innerWidth - naturalW - pad));

      let top = openUp ? r.top - height - gap : r.bottom + gap;
      // Keep the menu fully inside the viewport even when space is tight.
      top = Math.max(pad, Math.min(top, window.innerHeight - height - pad));

      if (scrollEl) {
        scrollEl.style.maxHeight = '';
        scrollEl.style.overflow = '';
      }

      setStyle({
        position: 'fixed',
        top,
        left,
        width: naturalW,
        minWidth,
        height,
        maxHeight: maxH,
        zIndex,
        visibility: 'visible',
        overflow: hasFooter ? 'hidden' : 'auto',
        display: hasFooter ? 'flex' : undefined,
        flexDirection: hasFooter ? 'column' : undefined,
      });
    };

    place();
    const id = requestAnimationFrame(place);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      cancelAnimationFrame(id);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, anchorRef, align, placement, minWidth, maxMenuHeight, hasFooter, zIndex]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t)) return;
      if (anchorRef.current?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, anchorRef]);

  if (!open) return null;

  return createPortal(
    <div
      ref={menuRef}
      className={`tool-menu floating-menu ${className}`.trim()}
      style={{ ...style, WebkitAppRegion: 'no-drag' }}
      {...(onMouseEnter ? { [HOVER_CARD_ATTR]: '' } : {})}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {hasFooter ? <div className="floating-menu-scroll">{children}</div> : children}
      {hasFooter ? <div className="floating-menu-footer">{footer}</div> : null}
    </div>,
    document.body,
  );
}
