import { describe, expect, it } from 'vitest';
import { fitMcpAppHeight, MCP_APP_MIN_HEIGHT } from './app-height.js';

describe('fitMcpAppHeight', () => {
  it('takes the reported height, rounded up so the card never scrolls a pixel', () => {
    expect(fitMcpAppHeight(1400.2, 852)).toBe(1401);
  });

  it('keeps a small card at the floor', () => {
    expect(fitMcpAppHeight(40, 852)).toBe(MCP_APP_MIN_HEIGHT);
    expect(fitMcpAppHeight(Number.NaN, 852)).toBe(MCP_APP_MIN_HEIGHT);
  });

  it('stops an app that keeps growing to fit its own viewport at three screens', () => {
    expect(fitMcpAppHeight(50_000, 852)).toBe(2556);
    expect(fitMcpAppHeight(50_000, 0)).toBe(2400);
  });
});

describe('fitMcpAppHeight creep guard', () => {
  it('holds a screen-tall card when a 100vh app reports a few pixels more', () => {
    expect(fitMcpAppHeight(900 + 32, 852, 900)).toBe(900);
  });

  it('still follows a small card growing by a little', () => {
    expect(fitMcpAppHeight(400 + 32, 852, 400)).toBe(432);
  });

  it('follows a real jump and any shrink, even past a screen', () => {
    expect(fitMcpAppHeight(1600, 852, 900)).toBe(1600);
    expect(fitMcpAppHeight(500, 852, 900)).toBe(500);
  });
});
