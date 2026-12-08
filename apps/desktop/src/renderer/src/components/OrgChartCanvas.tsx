import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createDeferredClick } from '../lib/deferred-click';
import { useChatPreview } from '../lib/chat-preview-context';
import {
  clampOrgPan,
  doubleClickZoom,
  fitOrgView,
  ORG_DRAG_THRESHOLD,
  ORG_ZOOM_MAX,
  ORG_ZOOM_MIN,
  ORG_ZOOM_STEP,
  wheelZoomFactor,
  zoomOrgViewAt,
  type OrgView,
  type Size,
} from '../lib/org-chart-zoom';

const CONTROLS = '.orgc-zoom-controls';

/**
 * Pan/zoom surface for the Org chart. The cards and their CSS connectors are
 * one layer moved with `translate + scale`, so the lines stay aligned. Starts
 * at Fit and re-fits on resize or expand/collapse until the person zooms or
 * pans; Fit goes back. State lives while the page is open.
 *
 * Pinch / ctrl+wheel / ⌘ +−0 (focused) zoom around the cursor; double-click
 * anywhere zooms one step in (Option: out). Wheel and drag pan; a drag past
 * ORG_DRAG_THRESHOLD is not a click. A card's open waits out the double-click
 * window, so the first click of a double-click never opens it — cards call the
 * `open` passed to `children`.
 */
export function OrgChartCanvas({
  onOpen,
  children,
}: {
  onOpen: (id: string) => void;
  children: (open: (id: string) => void) => ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  // A hover card is placed at its card's old spot: pan and zoom close it.
  const preview = useChatPreview();
  const closePreviewRef = useRef(preview.close);
  closePreviewRef.current = preview.close;
  const layer = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<OrgView>({ x: 0, y: 0, scale: 1 });
  const [animate, setAnimate] = useState(false);
  const fit = useRef(true);
  const drag = useRef<{ id: number; x: number; y: number; view: OrgView; moved: boolean } | null>(null);
  const swallowClick = useRef(false);
  const deferred = useRef(createDeferredClick());
  /** Click count of the click being handled (set in capture, before the card's onClick). */
  const clickDetail = useRef(0);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const open = useCallback((id: string) => {
    deferred.current.click(() => onOpenRef.current(id), clickDetail.current);
  }, []);
  // Leaving the page drops a pending open.
  useEffect(() => () => deferred.current.cancel(), []);

  const sizes = useCallback((): { content: Size; port: Size } | null => {
    const v = viewport.current;
    const l = layer.current;
    if (!v || !l) return null;
    return {
      content: { width: l.offsetWidth, height: l.offsetHeight },
      port: { width: v.clientWidth, height: v.clientHeight },
    };
  }, []);

  /** Apply a view; `manual` leaves Fit mode. */
  const apply = useCallback(
    (next: OrgView | ((prev: OrgView) => OrgView), opts: { manual: boolean; animate?: boolean }) => {
      const s = sizes();
      if (opts.manual) fit.current = false;
      setAnimate(Boolean(opts.animate));
      setView((prev) => {
        const v = typeof next === 'function' ? next(prev) : next;
        return s ? clampOrgPan(v, s.content, s.port) : v;
      });
    },
    [sizes],
  );

  const refit = useCallback(
    (animated = false) => {
      const s = sizes();
      if (!s) return;
      fit.current = true;
      setAnimate(animated);
      setView(fitOrgView(s.content, s.port));
    },
    [sizes],
  );

  // Fit on open; re-fit (or re-clamp) when the window or the tree's shape changes.
  useLayoutEffect(() => {
    refit();
    const v = viewport.current;
    const l = layer.current;
    if (!v || !l || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (fit.current) refit();
      else apply((prev) => prev, { manual: false });
    });
    ro.observe(v);
    ro.observe(l);
    return () => ro.disconnect();
  }, [refit, apply]);

  const zoomAt = useCallback(
    (factor: number, at?: { x: number; y: number }, animated = false) => {
      const v = viewport.current;
      const point = at ?? (v ? { x: v.clientWidth / 2, y: v.clientHeight / 2 } : { x: 0, y: 0 });
      apply((prev) => zoomOrgViewAt(prev, prev.scale * factor, point), { manual: true, animate: animated });
    },
    [apply],
  );

  // Wheel needs a non-passive listener to stop the page from scrolling/zooming.
  useEffect(() => {
    const v = viewport.current;
    if (!v) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest(CONTROLS)) return;
      e.preventDefault();
      closePreviewRef.current?.();
      const rect = v.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) {
        zoomAt(wheelZoomFactor(e.deltaY, e.deltaMode), { x: e.clientX - rect.left, y: e.clientY - rect.top });
        return;
      }
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? v.clientHeight : 1;
      apply((prev) => ({ ...prev, x: prev.x - e.deltaX * unit, y: prev.y - e.deltaY * unit }), { manual: true });
    };
    v.addEventListener('wheel', onWheel, { passive: false });
    return () => v.removeEventListener('wheel', onWheel);
  }, [apply, zoomAt]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    swallowClick.current = false;
    if (e.button !== 0 || (e.target as HTMLElement).closest(CONTROLS)) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, view, moved: false };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved) {
      if (Math.hypot(dx, dy) <= ORG_DRAG_THRESHOLD) return;
      d.moved = true;
      closePreviewRef.current?.();
      viewport.current?.setPointerCapture(e.pointerId);
    }
    apply({ ...d.view, x: d.view.x + dx, y: d.view.y + dy }, { manual: true });
  };
  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (d.moved) swallowClick.current = true;
    drag.current = null;
  };
  // A drag that ends over a card must not open it; the second click of a
  // double-click does nothing but the zoom (cards and toggles alike).
  const onClickCapture = (e: ReactMouseEvent<HTMLDivElement>) => {
    clickDetail.current = e.detail;
    const inControls = (e.target as HTMLElement).closest(CONTROLS);
    if (!swallowClick.current && (e.detail < 2 || inControls)) return;
    if (swallowClick.current || e.detail >= 2) deferred.current.cancel();
    swallowClick.current = false;
    e.preventDefault();
    e.stopPropagation();
  };

  const onDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const v = viewport.current;
    if (!v || (e.target as HTMLElement).closest(CONTROLS)) return;
    e.preventDefault();
    deferred.current.cancel();
    closePreviewRef.current?.();
    const rect = v.getBoundingClientRect();
    const at = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    apply((prev) => doubleClickZoom(prev, at, e.altKey), { manual: true, animate: true });
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    if (e.key === '=' || e.key === '+') zoomAt(ORG_ZOOM_STEP, undefined, true);
    else if (e.key === '-' || e.key === '_') zoomAt(1 / ORG_ZOOM_STEP, undefined, true);
    else if (e.key === '0') refit(true);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const pct = Math.round(view.scale * 100);
  return (
    <div
      ref={viewport}
      className="org-chart-viewport"
      tabIndex={0}
      aria-label="Org chart. Drag or scroll to pan; double-click, pinch, Control-scroll or Command plus and minus to zoom (Option-double-click zooms out); Command 0 to fit."
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onClickCapture={onClickCapture}
      onDoubleClick={onDoubleClick}
      onKeyDown={onKeyDown}
    >
      <div
        ref={layer}
        className={`org-chart-layer${animate ? ' is-animating' : ''}`}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      >
        {children(open)}
      </div>
      <div className="orgc-zoom-controls" role="group" aria-label="Zoom">
        <button
          type="button"
          title="Zoom out (⌘−)"
          aria-label="Zoom out"
          disabled={view.scale <= ORG_ZOOM_MIN + 1e-3}
          onClick={() => zoomAt(1 / ORG_ZOOM_STEP, undefined, true)}
        >
          −
        </button>
        <span className="orgc-zoom-pct" aria-live="polite">
          {pct}%
        </span>
        <button
          type="button"
          title="Zoom in (⌘+)"
          aria-label="Zoom in"
          disabled={view.scale >= ORG_ZOOM_MAX - 1e-3}
          onClick={() => zoomAt(ORG_ZOOM_STEP, undefined, true)}
        >
          +
        </button>
        <button type="button" className="orgc-zoom-fit" title="Fit the chart (⌘0)" onClick={() => refit(true)}>
          Fit
        </button>
      </div>
    </div>
  );
}
