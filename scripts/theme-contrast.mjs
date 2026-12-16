#!/usr/bin/env node
/**
 * WCAG contrast for the desktop palettes, tested on the pairs the app renders.
 *
 *   node scripts/theme-contrast.mjs            # summary + failures, both themes
 *   node scripts/theme-contrast.mjs --all      # every pair
 *   node scripts/theme-contrast.mjs --markdown # every pair as a Markdown table
 *
 * Pairs come from the renderer CSS, not a hand-picked list:
 *
 * - Every `color:` is text (4.5:1) unless its selector is a glyph (icon, dot,
 *   spinner, gutter, …), which is a graphic (3:1).
 * - Text is tested on the fill its own rule (or the same element's base or
 *   state rule) draws. Without one, it is tested on every surface text sits
 *   on: canvas (--bg), cards and sidebars (--bg-elevated), and each neutral
 *   hover / selected / active row fill found in the CSS, laid over both.
 * - A translucent fill is laid over every surface above (canvas, card, rows).
 * - Code and diff text (`.tool-diff*`, `.hljs*`, `tok-*`, PR page diffs) is
 *   also tested on every diff-line fill (add, delete, strong, selected).
 * - Control boundaries: the fill of a switch track, checkbox, or radio needs
 *   3:1 on canvas and card (WCAG non-text contrast).
 * - Graphics: inset stripes (`box-shadow: inset … var(--x)`), opaque
 *   `background` on glyph selectors (gutters, dots, bars), and `stroke`/`fill`.
 * - Exempt: disabled controls, the Appearance tiles (an illustration), brand
 *   logos, and `opacity` < 0.6 (inactive by design).
 *
 * scripts/check-css-tokens.mjs fails CI on any failure here, and on palettes
 * that stop defining the same tokens.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
const STYLES = join(ROOT, 'apps/desktop/src/renderer/src/styles');
export const THEME_CSS = join(STYLES, 'theme.css');

export const TEXT = 4.5;
export const GRAPHIC = 3;

// ── Palettes ────────────────────────────────────────────────────────────────

function declarations(body) {
  const out = new Map();
  const noComments = body.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of noComments.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim());
  return out;
}

/** dark (first `:root`), light (the light media block), shared (the last `:root`). */
export function parseThemeCss(css = readFileSync(THEME_CSS, 'utf8')) {
  const media = css.match(/@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root\s*\{([\s\S]*?)\}\s*\}/);
  if (!media) throw new Error('theme.css: no light palette (@media (prefers-color-scheme: light) { :root { … } })');
  const before = css.slice(0, media.index);
  const after = css.slice(media.index + media[0].length);
  const dark = before.match(/:root\s*\{([\s\S]*?)\}/);
  const shared = after.match(/:root\s*\{([\s\S]*?)\}/);
  if (!dark) throw new Error('theme.css: no dark palette (:root { … } before the light block)');
  return {
    dark: declarations(dark[1]),
    light: declarations(media[1]),
    shared: shared ? declarations(shared[1]) : new Map(),
  };
}

/** Tokens one palette defines and the other does not. */
export function paletteMismatches(parsed = parseThemeCss()) {
  const out = [];
  for (const k of parsed.dark.keys()) if (!parsed.light.has(k)) out.push(`${k} is in dark but not light`);
  for (const k of parsed.light.keys()) if (!parsed.dark.has(k)) out.push(`${k} is in light but not dark`);
  return out;
}

// ── Color math ──────────────────────────────────────────────────────────────

const NAMED = { transparent: [0, 0, 0, 0], white: [255, 255, 255, 1], black: [0, 0, 0, 1] };

function parseLiteral(v) {
  const s = v.trim().toLowerCase();
  if (s in NAMED) return NAMED[s];
  let m = s.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
    const n = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
    return n.concat(h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1);
  }
  m = s.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/);
  if (m) {
    const a = m[4] == null ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : Number(m[4]);
    return [Number(m[1]), Number(m[2]), Number(m[3]), a];
  }
  return null;
}

/** Split on top-level commas. */
function splitArgs(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function mix(a, pa, b, pb) {
  const total = pa + pb;
  const wa = pa / total;
  const wb = pb / total;
  const alpha = a[3] * wa + b[3] * wb;
  const scale = Math.min(1, total);
  if (alpha === 0) return [0, 0, 0, 0];
  const ch = [0, 1, 2].map((i) => (a[i] * a[3] * wa + b[i] * b[3] * wb) / alpha);
  return ch.concat(alpha * scale);
}

/** Evaluate one color expression against a palette; null when it is not one. */
export function evalColor(value, palette, shared, depth = 0) {
  if (depth > 12) return null;
  const v = value.trim().replace(/\s*!important$/, '');
  const lit = parseLiteral(v);
  if (lit) return lit;
  let m = v.match(/^var\(\s*(--[a-z0-9-]+)\s*(?:,\s*([\s\S]+))?\)$/i);
  if (m) {
    const raw = palette.get(m[1]) ?? shared.get(m[1]);
    if (raw != null) return evalColor(raw, palette, shared, depth + 1);
    return m[2] ? evalColor(m[2], palette, shared, depth + 1) : null;
  }
  m = v.match(/^color-mix\(\s*in\s+srgb\s*,([\s\S]+)\)$/i);
  if (m) {
    const parts = splitArgs(m[1]);
    if (parts.length !== 2) return null;
    const parse = (p) => {
      const pm = p.match(/^([\s\S]*?)\s+([\d.]+)%$/) ?? p.match(/^([\d.]+)%\s+([\s\S]*)$/);
      if (!pm) return { color: evalColor(p, palette, shared, depth + 1), pct: null };
      const [c, pct] = /^[\d.]+$/.test(pm[1]) ? [pm[2], pm[1]] : [pm[1], pm[2]];
      return { color: evalColor(c, palette, shared, depth + 1), pct: Number(pct) / 100 };
    };
    const a = parse(parts[0]);
    const b = parse(parts[1]);
    if (!a.color || !b.color) return null;
    let pa = a.pct;
    let pb = b.pct;
    if (pa == null && pb == null) pa = pb = 0.5;
    else if (pa == null) pa = 1 - pb;
    else if (pb == null) pb = 1 - pa;
    return mix(a.color, pa, b.color, pb);
  }
  return null;
}

/** `fg` (with alpha) laid over an opaque `bg`. */
export function composite(fg, bg) {
  const a = fg[3];
  return [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)).concat(1);
}

function luminance([r, g, b]) {
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// ── CSS rules ───────────────────────────────────────────────────────────────

/** Flat list of { selector, decls: Map, file } (inside @media / @container too; not @keyframes). */
export function parseRules(css, file = '') {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  const walk = (text) => {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('{', i);
      if (open < 0) break;
      const head = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}') depth--;
        j++;
      }
      const body = text.slice(open + 1, j - 1);
      if (head.startsWith('@')) {
        if (!/^@keyframes/.test(head)) walk(body);
      } else {
        const decls = new Map();
        for (const d of body.split(/;(?![^(]*\))/)) {
          const k = d.indexOf(':');
          if (k < 0) continue;
          const prop = d.slice(0, k).trim().toLowerCase();
          const val = d.slice(k + 1).trim();
          if (prop && val) decls.set(prop, val);
        }
        for (const sel of splitArgs(head)) rules.push({ selector: sel.replace(/\s+/g, ' '), decls, file });
      }
      i = j;
    }
  };
  walk(src);
  return rules;
}

function rendererRules() {
  const out = [];
  for (const name of readdirSync(STYLES)) {
    if (!name.endsWith('.css') || name === 'theme.css') continue;
    out.push(...parseRules(readFileSync(join(STYLES, name), 'utf8'), relative(ROOT, join(STYLES, name))));
  }
  return out;
}

const EXEMPT = /switch-knob|::before|::after|run-hero|:disabled|\[disabled\]|\.is-disabled|theme-swatch|picker-logo|brand-mark|workspace-glyph|::selection|::-webkit-scrollbar|::placeholder/;
const GLYPH =
  /(?:^|\s)(?:svg|path)\b|[\s>+~.#-](?:icon|glyph|spinner|chevron|caret|dot|knob|ring|tick|bar|gutter|stripe|mark|cube|logo|bolt|arrow|indicator|meter-fill|bar-fill|kbd-key)(?:[\s.:#[)-]|$)/i;
// A control whose fill is its boundary: switch tracks, checkboxes, radios (not knobs or labels).
const CONTROL = /(?:^|[\s.])[\w-]*(?:switch|checkbox|radio)(?![\w-])(?![^ ]*(?:knob|label|row|hint))/;
const STATE = /:hover|\.active\b|\.selected\b|\.is-active\b|\.is-selected\b|\.is-current\b|\[aria-selected|\[aria-current/;
const CODE = /tool-diff|\.hljs|tok-|diff-line|\.md pre|code-view/;
const DIFF_FILL = /tool-diff-line|hljs-addition|hljs-deletion/;
const NEUTRAL = /^(?:var\(--(?:bg|bg-elevated|bg-hover|bg-input|text|text-secondary|muted|wash-[123]|border|border-subtle|border-strong)\)|transparent|color-mix\(in srgb, var\(--(?:text|bg|bg-input|bg-elevated|bg-hover)\)[^()]*(?:var\(--(?:text|bg|bg-input|bg-elevated|bg-hover)\))?[^()]*\))$/;

/** Same element, without state: `.a.b:hover:not(:disabled)` → `.a.b`. */
function baseKey(sel) {
  return sel
    .replace(/:not\([^)]*\)/g, '')
    .replace(/:(?:hover|focus-visible|focus-within|focus|active)\b/g, '')
    .trim();
}

function fillOf(decls) {
  const bg = decls.get('background-color') ?? decls.get('background');
  if (!bg || /gradient|url\(/.test(bg)) return null;
  return bg;
}

function insetColor(shadow) {
  if (!/\binset\b/.test(shadow)) return null;
  const m = shadow.match(/(var\([^)]*\)|color-mix\((?:[^()]|\([^()]*\))*\)|#[0-9a-f]{3,8}\b)\s*$/i);
  return m ? m[1] : null;
}

/**
 * Every rendered pair, both themes:
 * { theme, file, selector, prop, fg, bg, surface, ratio, min, ok }.
 */
export function contrastResults(parsed = parseThemeCss(), rules = rendererRules()) {
  const byBase = new Map();
  for (const r of rules) {
    const k = baseKey(r.selector);
    if (!byBase.has(k)) byBase.set(k, []);
    byBase.get(k).push(r);
  }
  const rows = [];
  for (const theme of ['dark', 'light']) {
    const pal = parsed[theme];
    const ev = (v) => evalColor(v, pal, parsed.shared);
    const bases = [
      ['canvas', ev('var(--bg)')],
      ['card', ev('var(--bg-elevated)')],
    ];
    // Neutral row fills from hover / selected / active rules, laid over canvas and card.
    const surfaces = [...bases];
    const seenFill = new Set();
    for (const r of rules) {
      if (!STATE.test(r.selector) || r.decls.has('color') || EXEMPT.test(r.selector)) continue;
      const fill = fillOf(r.decls);
      if (!fill || !NEUTRAL.test(fill) || seenFill.has(fill)) continue;
      seenFill.add(fill);
      const c = ev(fill);
      if (!c || c[3] === 0) continue;
      // A row fill is a quiet step off its surface; a solid swatch (a dot, the Send button) is not.
      for (const [name, b] of bases) {
        const over = composite(c, b);
        if (contrastRatio(over, b) < 1.4) surfaces.push([`${fill} (${r.selector}) on ${name}`, over]);
      }
    }
    // Diff-line fills over canvas, for code text.
    const diffSurfaces = [];
    for (const r of rules) {
      if (!DIFF_FILL.test(r.selector) || GLYPH.test(r.selector)) continue;
      const fill = fillOf(r.decls);
      const c = fill && ev(fill);
      if (!c || c[3] === 0) continue;
      diffSurfaces.push([`${fill} (${r.selector})`, composite(c, bases[0][1])]);
    }

    // Terminal, run, and setup panels: their own warm surfaces.
    const termSurfaces = [];
    for (const r of rules) {
      const fill = fillOf(r.decls);
      if (!fill || !/var\(--term-/.test(fill) || GLYPH.test(r.selector) || /-sep\b|divider|rule\b/.test(r.selector)) continue;
      const c = ev(fill);
      if (c && c[3] >= 1) termSurfaces.push([`${fill} (${r.selector})`, c]);
      else if (c && c[3] > 0) termSurfaces.push([`${fill} (${r.selector}) on --term-bg`, composite(c, ev('var(--term-bg)'))]);
    }

    // A glyph inside a diff line sits on that line's fills (plain and selected).
    const lineFills = (selector) => {
      const ancestor = selector.split(' ').slice(0, -1).join(' ');
      const classes = ancestor.match(/\.[\w-]+/g) ?? [];
      if (!classes.length) return diffSurfaces;
      const out = [];
      for (const r of rules) {
        if (r.selector.includes(' ') || !classes.every((c) => new RegExp(`\\${c}(?![\\w-])`).test(r.selector))) continue;
        const fill = fillOf(r.decls);
        const c = fill && ev(fill);
        if (c && c[3] > 0) out.push([`${fill} (${r.selector})`, composite(c, bases[0][1])]);
      }
      return out.length ? out : diffSurfaces;
    };

    const push = (r, prop, fgValue, fg, list, min) => {
      for (const [surface, bg] of list) {
        const ratio = contrastRatio(composite(fg, bg), bg);
        rows.push({ theme, file: r.file, selector: r.selector, prop, fg: fgValue, surface, ratio, min, ok: ratio >= min - 1e-9 });
      }
    };
    const fillsOver = (fill, under = surfaces) => {
      const c = ev(fill);
      if (!c || c[3] === 0) return null;
      if (c[3] >= 1) return [[fill, c]];
      // A tint (a pill, a chip) shows whatever is under it: canvas, card, or a
      // hover / selected / active row (the terminal panels for --term-* chips).
      return under.map(([n, b]) => [`${fill} on ${n}`, composite(c, b)]);
    };

    for (const r of rules) {
      if (EXEMPT.test(r.selector)) continue;
      const opacity = Number(r.decls.get('opacity') ?? 1);
      if (opacity < 0.6) continue;
      const glyph = GLYPH.test(r.selector);
      const own = fillOf(r.decls);
      const siblings = byBase.get(baseKey(r.selector)) ?? [];

      // Text (or glyph) color.
      const colorValue = r.decls.get('color');
      if (colorValue && !/inherit|currentcolor/i.test(colorValue)) {
        const fg = ev(colorValue);
        if (fg && fg[3] > 0) {
          fg[3] *= opacity;
          const fill = own ?? siblings.map((s) => fillOf(s.decls)).find(Boolean);
          let list = fill ? fillsOver(fill, /var\(--term-/.test(colorValue) ? termSurfaces : surfaces) : null;
          if (glyph && fill) list = null; // a bar or dot with a fill draws no text
          if (!list && glyph && fill) {
            // nothing to test: handled as a graphic below
          } else if (!list) {
            // Token families say where a color is drawn: --term-* on the terminal panels,
            // --syntax-* and code text on the reading surface and diff lines.
            if (/var\(--term-/.test(colorValue)) list = termSurfaces;
            else if (/var\(--syntax-/.test(colorValue)) list = bases.slice(0, 1);
            else list = surfaces;
          }
          if (list && (CODE.test(r.selector) || /var\(--syntax-/.test(colorValue))) list = list.concat(diffSurfaces);
          if (list) push(r, 'color', colorValue, fg, list, glyph ? GRAPHIC : TEXT);
        }
      }
      // A fill with no color of its own takes the element's color from its base rule.
      if (own && !colorValue && !glyph) {
        const inherited = siblings.map((s) => s.decls.get('color')).find((c) => c && !/inherit|currentcolor/i.test(c));
        const fg = inherited && ev(inherited);
        const list = fillsOver(own);
        if (fg && list && list.some(([, c]) => c[3] > 0)) push(r, 'color (base rule)', inherited, fg, list, TEXT);
      }
      // Graphics: inset stripes, opaque glyph fills, strokes.
      const shadow = r.decls.get('box-shadow');
      const stripe = shadow && insetColor(shadow);
      if (stripe) {
        const c = ev(stripe);
        if (c && c[3] >= 1) push(r, 'box-shadow inset', stripe, c, surfaces, GRAPHIC);
      }
      // Control boundaries (WCAG 1.4.11): a switch track, checkbox, or radio is
      // seen only by its fill, so that fill needs 3:1 on the surface it sits on.
      if (own && CONTROL.test(r.selector)) {
        const c = ev(own);
        if (c && c[3] >= 1) push(r, 'background (control)', own, c, bases, GRAPHIC);
      }
      // Structural neutrals (tracks, toolbars, hover fills) are not marks.
      if (glyph && own && !/^var\(--(?:bg|bg-[a-z]+|border[a-z-]*|wash-\d|text|muted-dim|code-bg)\)$|^color-mix\(in srgb, var\(--(?:text|bg)/.test(own)) {
        const c = ev(own);
        if (c && c[3] >= 1) {
          const list = CODE.test(r.selector) ? bases.slice(0, 1).concat(lineFills(r.selector)) : bases;
          push(r, 'background (graphic)', own, c, list, GRAPHIC);
        }
      }
      for (const prop of ['stroke', 'fill']) {
        const v = r.decls.get(prop);
        if (v && /^var\(--(?:bg|bg-[a-z]+|border[a-z-]*|wash-\d)\)$/.test(v)) continue;
        const c = v && ev(v);
        if (c && c[3] >= 1) push(r, prop, v, c, bases, GRAPHIC);
      }
    }
  }
  return rows;
}

export function contrastFailures(parsed, rules) {
  const seen = new Set();
  const out = [];
  for (const r of contrastResults(parsed, rules)) {
    if (r.ok) continue;
    const key = `${r.theme}|${r.selector}|${r.prop}|${r.fg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(`${r.theme}: ${r.selector} ${r.prop} ${r.fg} is ${r.ratio.toFixed(2)}:1 on ${r.surface} (needs ${r.min}:1)`);
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const rows = contrastResults();
  const all = process.argv.includes('--all');
  const md = process.argv.includes('--markdown');
  if (md) {
    console.log('| Theme | Selector | Property | Foreground | On | Ratio | Needs | |');
    console.log('|---|---|---|---|---|---:|---:|---|');
  }
  for (const r of rows) {
    if (!all && !md && r.ok) continue;
    const cells = [r.theme, r.selector, r.prop, r.fg, r.surface, `${r.ratio.toFixed(2)}:1`, `${r.min}:1`, r.ok ? 'ok' : 'FAIL'];
    console.log(md ? `| ${cells.map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |` : cells.join('\t'));
  }
  const failed = rows.filter((r) => !r.ok).length;
  const rulesTested = new Set(rows.map((r) => `${r.selector}|${r.prop}`)).size;
  console.error(`${rows.length - failed}/${rows.length} rendered pairs pass (${rulesTested} declarations, both themes)`);
  process.exit(failed ? 1 : 0);
}
