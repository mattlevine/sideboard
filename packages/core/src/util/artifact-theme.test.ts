import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_THEME_COLORS,
  ARTIFACT_THEME_MARK,
  artifactSvgPage,
  injectArtifactTheme,
  svgFollowsTheme,
} from './artifact-theme.js';
import { phoneDocumentHtml } from '../../../../apps/mobile/phone-display.ts';

const STYLED = '<!DOCTYPE html><html lang="en"><head><style>body{background:#fffbe6}</style></head><body><p>x</p></body></html>';

describe('injectArtifactTheme', () => {
  it('sets data-theme on <html> and puts the theme layer before the page’s own styles', () => {
    const out = injectArtifactTheme(STYLED, 'dark', { follow: true });
    expect(out).toMatch(/^<!DOCTYPE html><html lang="en" data-theme="dark"><head><style data-sideboard-artifact-theme>/);
    // The page's own rule comes after ours, and ours sits in a cascade layer, so the page wins.
    expect(out.indexOf(ARTIFACT_THEME_MARK)).toBeLessThan(out.indexOf('body{background:#fffbe6}'));
    expect(out).toContain('@layer sideboard-artifact-base{');
    expect(out).toContain(`:root[data-theme="dark"]{color-scheme:dark;background:${ARTIFACT_THEME_COLORS.dark.bg}`);
    expect(out).toContain(`:root{color-scheme:light;background:${ARTIFACT_THEME_COLORS.light.bg}`);
  });

  it('never inverts or filters a page', () => {
    const out = injectArtifactTheme(STYLED, 'dark', { follow: true });
    expect(out).not.toMatch(/filter\s*:|invert\(/);
  });

  it('follows prefers-color-scheme only when asked (desktop), else stays fixed (phone)', () => {
    expect(injectArtifactTheme(STYLED, 'light', { follow: true })).toContain('F = true');
    const fixed = injectArtifactTheme(STYLED, 'dark');
    expect(fixed).toContain('var T = "dark", F = false');
  });

  it('replaces a data-theme the page hard-coded', () => {
    const out = injectArtifactTheme('<html data-theme="light" class="a"><body>x</body></html>', 'dark');
    expect(out).toMatch(/^<html class="a" data-theme="dark"><head><style data-sideboard-artifact-theme>/);
    expect(out).not.toContain('data-theme="light" class');
  });

  it('adds a head when there is none, and keeps a fragment’s doctype first', () => {
    expect(injectArtifactTheme('<html><body>x</body></html>', 'dark')).toMatch(
      /^<html data-theme="dark"><head><style data-sideboard-artifact-theme>/,
    );
    const fragment = injectArtifactTheme('<!doctype html><h1>Hi</h1>', 'light');
    expect(fragment.startsWith('<!doctype html><style data-sideboard-artifact-theme>')).toBe(true);
    expect(injectArtifactTheme('<h1>Hi</h1>', 'light').startsWith(`<style ${ARTIFACT_THEME_MARK}>`)).toBe(true);
  });

  it('does not mistake <header> for <head>', () => {
    const out = injectArtifactTheme('<html><header>top</header><body>x</body></html>', 'dark');
    expect(out).toContain('<html data-theme="dark"><head><style data-sideboard-artifact-theme>');
    expect(out).toContain('<header>top</header>');
  });

  it('is idempotent', () => {
    const once = injectArtifactTheme(STYLED, 'dark', { follow: true });
    expect(injectArtifactTheme(once, 'light', { follow: true })).toBe(once);
  });
});

describe('artifact SVG pages', () => {
  it('detects an SVG drawn for the theme', () => {
    expect(svgFollowsTheme('<svg><path stroke="currentColor"/></svg>')).toBe(true);
    expect(svgFollowsTheme('<svg><rect fill="var(--accent)"/></svg>')).toBe(true);
    expect(svgFollowsTheme('<svg><style>@media (prefers-color-scheme: dark){}</style></svg>')).toBe(true);
    expect(svgFollowsTheme('<svg><path stroke="#222"/></svg>')).toBe(false);
  });

  it('puts a theme-aware SVG on the themed page and any other SVG on white', () => {
    const themed = artifactSvgPage('<svg><path stroke="currentColor"/></svg>');
    expect(themed).not.toContain('color-scheme:light');
    expect(themed).not.toContain(ARTIFACT_THEME_COLORS.light.bg);
    const paper = artifactSvgPage('<svg><path stroke="#222"/></svg>');
    expect(paper).toContain('html{color-scheme:light}');
    expect(paper).toContain(`background:${ARTIFACT_THEME_COLORS.light.bg}`);
  });
});

describe('phone artifact documents', () => {
  it('themes HTML artifacts dark (the phone app is dark only) and keeps the viewport', () => {
    const out = phoneDocumentHtml('html', '<html><head><title>t</title></head><body>x</body></html>');
    expect(out).toContain('<html data-theme="dark">');
    expect(out).toContain('name="viewport"');
    expect(out).toContain('var T = "dark", F = false');
  });

  it('wraps a bare SVG in a themed page', () => {
    const out = phoneDocumentHtml('svg', '<svg><circle fill="currentColor"/></svg>');
    expect(out).toContain('<html data-theme="dark">');
    expect(out).toContain('<circle fill="currentColor"/>');
  });
});
