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
  zoomOrgViewToBox,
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

describe('pan and subtree zoom', () => {
  it('keeps part of the chart on screen while panning', () => {
    const content = { width: 2000, height: 1000 };
    const gone = clampOrgPan({ x: 5000, y: -5000, scale: 1 }, content, port, 80);
    expect(gone.x).toBe(1000 - 80);
    expect(gone.y).toBe(80 - 1000);
    const fine = { x: -300, y: 20, scale: 1 };
    expect(clampOrgPan(fine, content, port, 80)).toEqual(fine);
  });

  it('zooms to a subtree box, capped at 100%', () => {
    const small = zoomOrgViewToBox({ x: 1000, y: 200, width: 240, height: 300 }, port, 20);
    expect(small.scale).toBe(1);
    // Box centre lands at viewport centre.
    expect(small.x + (1000 + 120) * small.scale).toBeCloseTo(500);
    const tall = zoomOrgViewToBox({ x: 0, y: 100, width: 960, height: 5000 }, port, 20);
    expect(tall.scale).toBe(ORG_ZOOM_MIN);
    expect(tall.y).toBeCloseTo(20 - 100 * tall.scale);
  });
});
