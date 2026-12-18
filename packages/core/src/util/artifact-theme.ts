/**
 * Artifact HTML follows Sideboard's light or dark theme.
 *
 * Node-free and import-free: the desktop main process (the
 * `sideboard-artifact:` protocol), the desktop renderer (SVG pages), and the
 * phone WebView (relative import) share it.
 *
 * What the host gives every artifact page:
 * - `data-theme="light|dark"` on the root element, kept current by a small
 *   script. On the desktop that script follows `prefers-color-scheme`, which
 *   Electron's `nativeTheme.themeSource` drives from Settings → Appearance in
 *   every frame, so the attribute, the media query, and the app always agree
 *   and a theme switch updates an open artifact without a reload. The phone
 *   app is dark only, so its pages are fixed dark.
 * - A base layer (`@layer`, so any unlayered page rule beats it): a palette
 *   (`color-scheme`, background, text) chosen by `data-sb-base`.
 * - Once the page's styles load (and on every theme change), the script
 *   measures what the page colors itself. It turns on a measuring rule that
 *   gives the base layer sentinel colors, so "the page set it" is simply
 *   "the computed value is not the sentinel" (explicit black text included),
 *   and the active `color-scheme` stays in place, so `light-dark()` resolves
 *   for the current theme. Then:
 *   - the background the body text sits on is the body's if opaque, else the
 *     page's `html` background, else none (the base layer's);
 *   - the base palette complements what the page set: that background's
 *     lightness, else the page's text color, else the theme;
 *   - the base background is dropped when the page paints its own
 *     (`data-sb-own-bg`), and the base text color when the page sets text
 *     (`data-sb-own-text`).
 *   Nothing is ever inverted or filtered.
 */

export type ArtifactTheme = 'light' | 'dark';

/** `--bg` and `--text` from apps/desktop/src/renderer/src/styles/theme.css. */
export const ARTIFACT_THEME_COLORS = {
  dark: { bg: '#121212', text: '#ededed' },
  light: { bg: '#ffffff', text: '#1d1d1f' },
} as const;

/** Marks the injected style and script (and makes injection idempotent). */
export const ARTIFACT_THEME_MARK = 'data-sideboard-artifact-theme';

/**
 * Sentinel colors the base layer takes while the script measures. No page
 * picks them by design; one that does is read as unstyled, which is harmless.
 */
export const ARTIFACT_THEME_SENTINEL = { text: [1, 2, 3], bg: [1, 2, 4] } as const;

export interface ArtifactThemeOptions {
  /**
   * Follow `prefers-color-scheme` inside the frame (desktop, where Electron's
   * `nativeTheme` drives it). False keeps `theme` fixed (the dark-only phone).
   */
  follow?: boolean;
}

function baseLayerCss(): string {
  const { dark, light } = ARTIFACT_THEME_COLORS;
  const [tr, tg, tb] = ARTIFACT_THEME_SENTINEL.text;
  const [br, bg, bb] = ARTIFACT_THEME_SENTINEL.bg;
  const darkBase = ':root[data-sb-base="dark"]';
  return (
    '@layer sideboard-artifact-base{' +
    ':root{color-scheme:light}' +
    `${darkBase}{color-scheme:dark}` +
    `:root:not([data-sb-own-bg]){background-color:${light.bg}}` +
    `${darkBase}:not([data-sb-own-bg]){background-color:${dark.bg}}` +
    `:root:not([data-sb-own-text]){color:${light.text}}` +
    `${darkBase}:not([data-sb-own-text]){color:${dark.text}}` +
    // Repeated attribute: outranks every rule above while measuring.
    ':root[data-sb-measure][data-sb-measure][data-sb-measure]' +
    `{background-color:rgb(${br}, ${bg}, ${bb});color:rgb(${tr}, ${tg}, ${tb})}` +
    '}'
  );
}

/**
 * Runs in the artifact page. ES5 on purpose: old WebViews, and no build step.
 * `T` is the theme at serve time; `F` follows `prefers-color-scheme`.
 */
function themeScript(theme: ArtifactTheme, follow: boolean): string {
  return `(function () {
  var T = ${JSON.stringify(theme)}, F = ${follow ? 'true' : 'false'};
  var TEXT = ${JSON.stringify(ARTIFACT_THEME_SENTINEL.text)}, BG = ${JSON.stringify(ARTIFACT_THEME_SENTINEL.bg)};
  var root = document.documentElement;
  var mq = F && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function current() { return mq ? (mq.matches ? 'dark' : 'light') : T; }
  function rgba(c) {
    var m = /^rgba?\\(([^)]*)\\)/.exec(c || '');
    if (m) {
      var p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(parseFloat);
      if (p.length >= 3) return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
    }
    try {
      var cv = document.createElement('canvas');
      cv.width = cv.height = 1;
      var x = cv.getContext('2d');
      x.fillStyle = c;
      x.fillRect(0, 0, 1, 1);
      var d = x.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    } catch (e) { return null; }
  }
  function is(p, s) { return !!p && p[0] === s[0] && p[1] === s[1] && p[2] === s[2]; }
  function opaque(p) { return !!p && p[3] > 0.05; }
  function light(p) { return (0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2]) / 255 > 0.5; }
  function flag(name, on) { if (on) root.setAttribute(name, ''); else root.removeAttribute(name); }
  function decide() {
    var t = current();
    root.setAttribute('data-theme', t);
    var body = document.body;
    if (!body) { root.setAttribute('data-sb-base', t); return; }
    // Measure under the theme's color-scheme, with sentinels in the base layer.
    root.setAttribute('data-sb-base', t);
    root.setAttribute('data-sb-measure', '');
    var hs = getComputedStyle(root), bs = getComputedStyle(body);
    var text = rgba(bs.color), bodyBg = rgba(bs.backgroundColor), rootBg = rgba(hs.backgroundColor);
    var image = bs.backgroundImage !== 'none' || hs.backgroundImage !== 'none';
    root.removeAttribute('data-sb-measure');
    var ownText = !!text && !is(text, TEXT);
    var behind = opaque(bodyBg) ? bodyBg : !is(rootBg, BG) && opaque(rootBg) ? rootBg : null;
    var base = behind ? (light(behind) ? 'light' : 'dark') : ownText ? (light(text) ? 'dark' : 'light') : t;
    flag('data-sb-own-bg', !!behind || image);
    flag('data-sb-own-text', ownText);
    root.setAttribute('data-sb-base', base);
  }
  decide();
  if (mq) {
    if (mq.addEventListener) mq.addEventListener('change', decide);
    else if (mq.addListener) mq.addListener(decide);
  }
  document.addEventListener('DOMContentLoaded', decide);
  window.addEventListener('load', decide);
})();`;
}

const DOCTYPE_RE = /^\s*<!doctype[^>]*>/i;
const HTML_TAG_RE = /<html(\s[^>]*)?>/i;
const HEAD_TAG_RE = /<head(\s[^>]*)?>/i;
const DATA_THEME_ATTR_RE = /\sdata-(?:theme|sb-[a-z-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;

/**
 * Add the theme layer to an artifact document: `data-theme` on `<html>`, then
 * the base style and theme script first in `<head>` so the page's own CSS
 * comes after (and, being unlayered, wins). Idempotent.
 */
export function injectArtifactTheme(
  html: string,
  theme: ArtifactTheme,
  opts: ArtifactThemeOptions = {},
): string {
  if (html.includes(ARTIFACT_THEME_MARK)) return html;
  const block =
    `<style ${ARTIFACT_THEME_MARK}>${baseLayerCss()}</style>` +
    `<script ${ARTIFACT_THEME_MARK}>${themeScript(theme, opts.follow === true)}</script>`;
  let out = html;
  let tagged = false;
  out = out.replace(HTML_TAG_RE, (_tag, attrs: string | undefined) => {
    tagged = true;
    const rest = (attrs ?? '').replace(DATA_THEME_ATTR_RE, '');
    return `<html${rest} data-theme="${theme}" data-sb-base="${theme}">`;
  });
  if (HEAD_TAG_RE.test(out)) return out.replace(HEAD_TAG_RE, (tag) => `${tag}${block}`);
  if (tagged) return out.replace(HTML_TAG_RE, (tag) => `${tag}<head>${block}</head>`);
  // A fragment: keep a leading doctype first so the page stays in standards mode.
  const doctype = DOCTYPE_RE.exec(out);
  if (doctype) return `${doctype[0]}${block}${out.slice(doctype[0].length)}`;
  return `${block}${out}`;
}

/**
 * An SVG drawn to follow the theme: `currentColor`, CSS variables, or its own
 * color-scheme rules. Anything else was drawn for a white page.
 */
export function svgFollowsTheme(svg: string): boolean {
  return /currentColor|var\(--|prefers-color-scheme|data-theme/i.test(svg);
}

/**
 * Page around a bare `<svg>` artifact. A theme-aware SVG sits on the themed
 * page (its `currentColor` is the theme's text color); any other SVG keeps the
 * white page it was drawn for, so dark strokes never vanish on a dark pane.
 */
export function artifactSvgPage(svg: string): string {
  const paper = svgFollowsTheme(svg)
    ? ''
    : `html{color-scheme:light}html,body{background:${ARTIFACT_THEME_COLORS.light.bg};color:${ARTIFACT_THEME_COLORS.light.text}}`;
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    // Only an SVG with a viewBox can scale down; a fixed-size one scrolls instead of being clipped.
    `<style>html,body{margin:0}body{padding:16px}body>svg[viewBox]{max-width:100%;height:auto}${paper}</style>` +
    `</head><body>${svg.trim()}</body></html>`
  );
}
