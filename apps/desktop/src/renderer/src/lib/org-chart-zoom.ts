/**
 * Pan/zoom math for the Org chart page. Pure: the view applies the result as
 * `translate(x, y) scale(scale)` (origin 0 0) on one layer that holds the cards
 * and their connectors, so they stay aligned at any zoom.
 */

export interface OrgView {
  /** Layer offset inside the viewport, in screen px. */
  x: number;
  y: number;
  scale: number;
}

export interface Size {
  width: number;
  height: number;
}

export const ORG_ZOOM_MIN = 0.25;
export const ORG_ZOOM_MAX = 2;
/** Smallest scale Fit uses for the whole chart; below it, Fit fits the width (then this) and you pan down. */
export const ORG_FIT_MIN_SCALE = 0.55;
/** Space Fit leaves around the chart. */
export const ORG_FIT_PADDING = 24;
/** Content kept on screen when panning, so the chart can't be lost off an edge. */
export const ORG_PAN_KEEP = 80;
/** One +/− step. */
export const ORG_ZOOM_STEP = 1.25;
/** Pointer travel (px) after which a press is a drag, not a click. */
export const ORG_DRAG_THRESHOLD = 4;

export function clampZoom(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(ORG_ZOOM_MAX, Math.max(ORG_ZOOM_MIN, scale));
}

/**
 * Shrink-to-fit: the largest scale ≤ 100% that shows the whole chart. If that
 * is below ORG_FIT_MIN_SCALE (text too small), fit the width instead and start
 * at the top; if even the width needs less, use ORG_FIT_MIN_SCALE, centred.
 */
export function fitOrgView(content: Size, viewport: Size, padding = ORG_FIT_PADDING): OrgView {
  if (content.width <= 0 || content.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { x: 0, y: 0, scale: 1 };
  }
  const availW = Math.max(1, viewport.width - padding * 2);
  const availH = Math.max(1, viewport.height - padding * 2);
  const byWidth = Math.min(1, availW / content.width);
  const whole = Math.min(byWidth, availH / content.height);
  if (whole >= ORG_FIT_MIN_SCALE) {
    return {
      scale: whole,
      x: (viewport.width - content.width * whole) / 2,
      y: Math.max(padding, (viewport.height - content.height * whole) / 2),
    };
  }
  const scale = Math.max(byWidth, ORG_FIT_MIN_SCALE);
  return { scale, x: (viewport.width - content.width * scale) / 2, y: padding };
}

/** Zoom to `next` keeping the content point under `at` (viewport px) fixed. */
export function zoomOrgViewAt(view: OrgView, next: number, at: { x: number; y: number }): OrgView {
  const scale = clampZoom(next);
  const cx = (at.x - view.x) / view.scale;
  const cy = (at.y - view.y) / view.scale;
  return { scale, x: at.x - cx * scale, y: at.y - cy * scale };
}

/** Keep at least ORG_PAN_KEEP px of the chart (or all of it, if smaller) inside the viewport. */
export function clampOrgPan(view: OrgView, content: Size, viewport: Size, keep = ORG_PAN_KEEP): OrgView {
  const w = content.width * view.scale;
  const h = content.height * view.scale;
  const kx = Math.min(keep, w);
  const ky = Math.min(keep, h);
  return {
    scale: view.scale,
    x: Math.min(viewport.width - kx, Math.max(kx - w, view.x)),
    y: Math.min(viewport.height - ky, Math.max(ky - h, view.y)),
  };
}

/**
 * Zoom so the box (content px, e.g. a card's subtree) fills the viewport, up to
 * 100% (never past ORG_ZOOM_MAX), aligned to the top so the card is on screen.
 */
export function zoomOrgViewToBox(
  box: { x: number; y: number; width: number; height: number },
  viewport: Size,
  padding = ORG_FIT_PADDING,
): OrgView {
  const scale = clampZoom(
    Math.min(1, (viewport.width - padding * 2) / Math.max(1, box.width), (viewport.height - padding * 2) / Math.max(1, box.height)),
  );
  const x = viewport.width / 2 - (box.x + box.width / 2) * scale;
  const fitsV = box.height * scale <= viewport.height - padding * 2;
  const y = fitsV ? viewport.height / 2 - (box.y + box.height / 2) * scale : padding - box.y * scale;
  return { scale, x, y };
}

/** Wheel delta → zoom factor (pinch on a trackpad arrives as ctrl+wheel). */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-Math.max(-50, Math.min(50, px)) * 0.01);
}
