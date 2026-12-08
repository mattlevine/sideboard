import { describe, expect, it } from 'vitest';
import {
  clampOrgPan,
  clampZoom,
  fitOrgView,
  ORG_FIT_MIN_SCALE,
  ORG_ZOOM_MAX,
  ORG_ZOOM_MIN,
  wheelZoomFactor,
  zoomOrgViewAt,
  doubleClickZoom,
  ORG_DBLCLICK_STEP,
} from './org-chart-zoom';

const port = { width: 1000, height: 600 };

describe('fitOrgView', () => {
  it('never scales a small chart past 100%, and centres it', () => {
    const v = fitOrgView({ width: 400, height: 200 }, port, 20);
    expect(v.scale).toBe(1);
    expect(v.x).toBe(300);
    expect(v.y).toBe(200);
  });

  it('shrinks a wide chart to show all of it', () => {
    const v = fitOrgView({ width: 1600, height: 400 }, port, 20);
    expect(v.scale).toBeCloseTo(960 / 1600);
    // Centred both ways: equal margins.
    expect(v.x).toBeCloseTo((1000 - 1600 * v.scale) / 2);
    expect(v.y).toBeCloseTo((600 - 400 * v.scale) / 2);
  });

  it('fits the width and starts at the top when fitting the height would make text unreadable', () => {
    const v = fitOrgView({ width: 1200, height: 3000 }, port, 20);
    expect(v.scale).toBeCloseTo(960 / 1200);
    expect(v.y).toBe(20);
  });

  it('holds the minimum readable scale when even the width does not fit', () => {
    const v = fitOrgView({ width: 6000, height: 600 }, port, 20);
    expect(v.scale).toBe(ORG_FIT_MIN_SCALE);
    expect(v.y).toBe(20);
  });

  it('is a no-op before layout', () => {
    expect(fitOrgView({ width: 0, height: 0 }, port)).toEqual({ x: 0, y: 0, scale: 1 });
  });
});

describe('zoom', () => {
  it('clamps zoom to 25%–200%', () => {
    expect(clampZoom(0.01)).toBe(ORG_ZOOM_MIN);
    expect(clampZoom(10)).toBe(ORG_ZOOM_MAX);
    expect(clampZoom(0.8)).toBe(0.8);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  it('keeps the point under the cursor fixed', () => {
    const before = { x: 100, y: 50, scale: 0.5 };
    const at = { x: 400, y: 300 };
    const contentAt = { x: (at.x - before.x) / before.scale, y: (at.y - before.y) / before.scale };
    const after = zoomOrgViewAt(before, 1, at);
    expect(after.scale).toBe(1);
    expect(after.x + contentAt.x * after.scale).toBeCloseTo(at.x);
    expect(after.y + contentAt.y * after.scale).toBeCloseTo(at.y);
  });

  it('stops at the clamp and still keeps the cursor point fixed', () => {
    const before = { x: 0, y: 0, scale: 1.8 };
    const after = zoomOrgViewAt(before, 5, { x: 200, y: 100 });
    expect(after.scale).toBe(ORG_ZOOM_MAX);
    expect(after.x).toBeCloseTo(200 - (200 / 1.8) * ORG_ZOOM_MAX);
  });

  it('turns wheel deltas into a bounded zoom factor (pinch arrives as ctrl+wheel)', () => {
    expect(wheelZoomFactor(-10)).toBeGreaterThan(1);
    expect(wheelZoomFactor(10)).toBeLessThan(1);
    expect(wheelZoomFactor(10) * wheelZoomFactor(-10)).toBeCloseTo(1);
    expect(wheelZoomFactor(100_000)).toBeCloseTo(wheelZoomFactor(50));
    expect(wheelZoomFactor(1, 1)).toBeCloseTo(wheelZoomFactor(16));
  });
});

describe('pan and double-click zoom', () => {
  it('keeps part of the chart on screen while panning', () => {
    const content = { width: 2000, height: 1000 };
    const gone = clampOrgPan({ x: 5000, y: -5000, scale: 1 }, content, port, 80);
    expect(gone.x).toBe(1000 - 80);
    expect(gone.y).toBe(80 - 1000);
    const fine = { x: -300, y: 20, scale: 1 };
    expect(clampOrgPan(fine, content, port, 80)).toEqual(fine);
  });

  it('double-click zooms one step in around the cursor; Option zooms out by the same step', () => {
    const start = { x: 40, y: 30, scale: 0.8 };
    const at = { x: 500, y: 250 };
    const contentAt = { x: (at.x - start.x) / start.scale, y: (at.y - start.y) / start.scale };
    const zin = doubleClickZoom(start, at, false);
    expect(zin.scale).toBeCloseTo(0.8 * ORG_DBLCLICK_STEP);
    expect(zin.x + contentAt.x * zin.scale).toBeCloseTo(at.x);
    expect(zin.y + contentAt.y * zin.scale).toBeCloseTo(at.y);
    const back = doubleClickZoom(zin, at, true);
    expect(back.scale).toBeCloseTo(start.scale);
    expect(back.x).toBeCloseTo(start.x);
    expect(back.y).toBeCloseTo(start.y);
    // Clamped at the ends.
    expect(doubleClickZoom({ x: 0, y: 0, scale: ORG_ZOOM_MAX }, at, false).scale).toBe(ORG_ZOOM_MAX);
    expect(doubleClickZoom({ x: 0, y: 0, scale: ORG_ZOOM_MIN }, at, true).scale).toBe(ORG_ZOOM_MIN);
  });
});
