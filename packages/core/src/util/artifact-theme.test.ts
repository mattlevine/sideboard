import { runInNewContext } from 'node:vm';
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
    expect(out).toMatch(/^<!DOCTYPE html><html lang="en" data-theme="dark" data-sb-base="dark"><head><style data-sideboard-artifact-theme>/);
    // The page's own rule comes after ours, and ours sits in a cascade layer, so the page wins.
    expect(out.indexOf(ARTIFACT_THEME_MARK)).toBeLessThan(out.indexOf('body{background:#fffbe6}'));
    expect(out).toContain('@layer sideboard-artifact-base{');
    expect(out).toContain(`:root[data-sb-base="dark"]:not([data-sb-own-bg]){background-color:${ARTIFACT_THEME_COLORS.dark.bg}}`);
    expect(out).toContain(`:root:not([data-sb-own-bg]){background-color:${ARTIFACT_THEME_COLORS.light.bg}}`);
    // While measuring, the base layer takes sentinel colors and outranks its other rules.
    expect(out).toContain(':root[data-sb-measure][data-sb-measure][data-sb-measure]{background-color:rgb(1, 2, 4);color:rgb(1, 2, 3)}');
    // Quirks-mode tables inherit the base text color; transitions pause while measuring.
    expect(out).toContain(':where(table){color:inherit}');
    expect(out).toContain(':root[data-sb-still],:root[data-sb-still] body{transition:none!important}');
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

  it('replaces a data-theme (and any data-sb-* flag) the page hard-coded', () => {
    const out = injectArtifactTheme('<html data-theme="light" class="a" data-sb-own-bg="1"><body>x</body></html>', 'dark');
    expect(out).not.toContain('data-sb-own-bg="1"');
    expect(out).toMatch(/^<html class="a" data-theme="dark" data-sb-base="dark"><head><style data-sideboard-artifact-theme>/);
    expect(out).not.toContain('data-theme="light" class');
  });

  it('adds a head when there is none, and keeps a fragment’s doctype first', () => {
    expect(injectArtifactTheme('<html><body>x</body></html>', 'dark')).toMatch(
      /^<html data-theme="dark" data-sb-base="dark"><head><style data-sideboard-artifact-theme>/,
    );
    const fragment = injectArtifactTheme('<!doctype html><h1>Hi</h1>', 'light');
    expect(fragment.startsWith('<!doctype html><style data-sideboard-artifact-theme>')).toBe(true);
    expect(injectArtifactTheme('<h1>Hi</h1>', 'light').startsWith(`<style ${ARTIFACT_THEME_MARK}>`)).toBe(true);
  });

  it('does not mistake <header> for <head>', () => {
    const out = injectArtifactTheme('<html><header>top</header><body>x</body></html>', 'dark');
    expect(out).toContain('<html data-theme="dark" data-sb-base="dark"><head><style data-sideboard-artifact-theme>');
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

  it('only shrinks an SVG that can scale (has a viewBox); a fixed-size one scrolls', () => {
    const page = artifactSvgPage('<svg width="900" height="80"><path stroke="currentColor"/></svg>');
    expect(page).toContain('body>svg[viewBox]{max-width:100%;height:auto}');
    expect(page).not.toMatch(/(^|[^>])svg\{max-width/);
  });
});

describe('phone artifact documents', () => {
  it('themes HTML artifacts dark (the phone app is dark only) and keeps the viewport', () => {
    const out = phoneDocumentHtml('html', '<html><head><title>t</title></head><body>x</body></html>');
    expect(out).toContain('<html data-theme="dark" data-sb-base="dark">');
    expect(out).toContain('name="viewport"');
    expect(out).toContain('var T = "dark", F = false');
  });

  it('wraps a bare SVG in a themed page', () => {
    const out = phoneDocumentHtml('svg', '<svg><circle fill="currentColor"/></svg>');
    expect(out).toContain('<html data-theme="dark" data-sb-base="dark">');
    expect(out).toContain('<circle fill="currentColor"/>');
  });
});

/**
 * DOM-free reproductions of the review findings on #650: run the injected
 * script in `vm` against a small model of computed styles. The base layer's
 * values come from the root's attributes (as in the real CSS); a page value,
 * when set, wins (unlayered beats the layer). `light-dark()` pages resolve
 * against the used color-scheme, which is `data-sb-base` when the page sets none.
 */
type Scheme = 'light' | 'dark';
type PageModel = {
  rootBg?: string | ((scheme: Scheme) => string);
  bodyBg?: string | ((scheme: Scheme) => string);
  text?: string | ((scheme: Scheme) => string);
};

type Probe = { throws?: boolean; reads?: Array<Record<string, string>> };

function runThemeScript(page: PageModel, theme: Scheme, probe: Probe = {}): Record<string, string> {
  const html = injectArtifactTheme('<html><head></head><body><p>x</p></body></html>', theme);
  const script = /<script data-sideboard-artifact-theme>([\s\S]*?)<\/script>/.exec(html)![1];
  const attrs: Record<string, string> = {};
  const root = {
    setAttribute: (k: string, v: string) => { attrs[k] = v; },
    removeAttribute: (k: string) => { delete attrs[k]; },
    getAttribute: (k: string) => attrs[k] ?? null,
  };
  const body = {};
  const listeners: Array<() => void> = [];
  const pick = (v: PageModel[keyof PageModel], scheme: Scheme) => (typeof v === 'function' ? v(scheme) : v);
  const base = { dark: { bg: 'rgb(18, 18, 18)', text: 'rgb(237, 237, 237)' }, light: { bg: 'rgb(255, 255, 255)', text: 'rgb(29, 29, 31)' } };
  const getComputedStyle = (el: unknown) => {
    probe.reads?.push({ ...attrs });
    if (probe.throws && 'data-sb-measure' in attrs) throw new Error('detection failed');
    const scheme = (attrs['data-sb-base'] as Scheme) || theme;
    const measuring = 'data-sb-measure' in attrs;
    const baseText = measuring ? 'rgb(1, 2, 3)' : 'data-sb-own-text' in attrs ? undefined : base[scheme].text;
    const baseBg = measuring ? 'rgb(1, 2, 4)' : 'data-sb-own-bg' in attrs ? 'rgba(0, 0, 0, 0)' : base[scheme].bg;
    const color = pick(page.text, scheme) ?? baseText ?? 'rgb(0, 0, 0)';
    if (el === root) return { backgroundColor: pick(page.rootBg, scheme) ?? baseBg, backgroundImage: 'none', color };
    return { backgroundColor: pick(page.bodyBg, scheme) ?? 'rgba(0, 0, 0, 0)', backgroundImage: 'none', color };
  };
  const document = {
    documentElement: root,
    body,
    addEventListener: (_: string, fn: () => void) => listeners.push(fn),
  };
  const window = { addEventListener: (_: string, fn: () => void) => listeners.push(fn) };
  runInNewContext(script, { document, window, getComputedStyle });
  for (const fn of listeners) fn();
  return attrs;
}

describe('theme script decisions (review #650 reproductions)', () => {
  it('an unstyled page takes the theme palette', () => {
    expect(runThemeScript({}, 'dark')).toEqual({ 'data-theme': 'dark', 'data-sb-base': 'dark' });
    expect(runThemeScript({}, 'light')).toEqual({ 'data-theme': 'light', 'data-sb-base': 'light' });
  });

  it('decides from the background behind the text: a dark body over a white root is dark', () => {
    const attrs = runThemeScript({ rootBg: 'rgb(255, 255, 255)', bodyBg: 'rgb(18, 18, 18)' }, 'light');
    expect(attrs['data-sb-base']).toBe('dark');
    expect('data-sb-own-bg' in attrs).toBe(true);
    expect('data-sb-own-text' in attrs).toBe(false);
  });

  it('falls back to the root background when the body is transparent', () => {
    expect(runThemeScript({ rootBg: 'rgb(32, 48, 64)' }, 'light')['data-sb-base']).toBe('dark');
  });

  it('treats explicit black text as set, so the page gets a light background', () => {
    const attrs = runThemeScript({ text: 'rgb(0, 0, 0)' }, 'dark');
    expect(attrs['data-sb-base']).toBe('light');
    expect('data-sb-own-text' in attrs).toBe(true);
    expect('data-sb-own-bg' in attrs).toBe(false);
  });

  it('measures light-dark() under the current theme, so it is not stuck in light', () => {
    const page: PageModel = {
      bodyBg: (s) => (s === 'dark' ? 'rgb(16, 16, 16)' : 'rgb(255, 255, 255)'),
      text: (s) => (s === 'dark' ? 'rgb(238, 238, 238)' : 'rgb(17, 17, 17)'),
    };
    expect(runThemeScript(page, 'dark')['data-sb-base']).toBe('dark');
    expect(runThemeScript(page, 'light')['data-sb-base']).toBe('light');
  });

  it('composites a translucent body tint over the root: 8% black over white is light', () => {
    const attrs = runThemeScript({ rootBg: 'rgb(255, 255, 255)', bodyBg: 'rgba(0, 0, 0, 0.08)' }, 'dark');
    expect(attrs['data-sb-base']).toBe('light');
    expect('data-sb-own-bg' in attrs).toBe(true);
  });

  it('composites a tint with no root background over the theme palette', () => {
    expect(runThemeScript({ bodyBg: 'rgba(0, 0, 0, 0.08)' }, 'dark')['data-sb-base']).toBe('dark');
    expect(runThemeScript({ bodyBg: 'rgba(0, 0, 0, 0.08)' }, 'light')['data-sb-base']).toBe('light');
  });

  it('measures only while transitions are suspended, and lifts both afterward', () => {
    const reads: Array<Record<string, string>> = [];
    const attrs = runThemeScript({ bodyBg: 'rgb(18, 18, 18)' }, 'light', { reads });
    const measuring = reads.filter((a) => 'data-sb-measure' in a);
    expect(measuring.length).toBeGreaterThan(0);
    expect(measuring.every((a) => 'data-sb-still' in a)).toBe(true);
    expect('data-sb-measure' in attrs || 'data-sb-still' in attrs).toBe(false);
  });

  it('never leaves a sentinel on when detection throws, and falls back to the theme', () => {
    const attrs = runThemeScript({ text: 'rgb(0, 0, 0)' }, 'dark', { throws: true });
    expect('data-sb-measure' in attrs).toBe(false);
    expect('data-sb-still' in attrs).toBe(false);
    expect(attrs['data-sb-base']).toBe('dark');
  });
});
