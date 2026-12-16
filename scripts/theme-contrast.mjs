#!/usr/bin/env node
/**
 * WCAG contrast for the desktop palettes in
 * apps/desktop/src/renderer/src/styles/theme.css (dark and light).
 *
 *   node scripts/theme-contrast.mjs            # table of every check, both themes
 *   node scripts/theme-contrast.mjs --markdown # same, as a Markdown table
 *
 * scripts/check-css-tokens.mjs runs `contrastFailures()` in CI: a palette
 * change that drops a state color, PR label, or diff color below AA fails.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = join(import.meta.dirname, '..');
export const THEME_CSS = join(ROOT, 'apps/desktop/src/renderer/src/styles/theme.css');

/** `--name: value;` pairs inside one block body. */
function declarations(body) {
  const out = new Map();
  const noComments = body.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of noComments.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim());
  return out;
}

/**
 * The three blocks of theme.css: dark (first `:root`), light (the
 * `prefers-color-scheme: light` media block), and shared (the last `:root`).
 */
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

/** [r, g, b, a] from #rgb / #rrggbb / rgb() / rgba(), else null. */
export function parseColor(value) {
  const v = value.trim().toLowerCase();
  let m = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (m) {
    const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1);
  }
  m = v.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] == null ? 1 : Number(m[4])];
  return null;
}

/** Resolve `var(--x)` chains against one palette (then shared) to a color. */
export function resolveToken(name, palette, shared, depth = 0) {
  const raw = palette.get(name) ?? shared.get(name);
  if (raw == null) throw new Error(`theme.css: ${name} is not defined`);
  const ref = raw.match(/^var\((--[a-z0-9-]+)\)$/);
  if (ref) {
    if (depth > 8) throw new Error(`theme.css: ${name} refers in a loop`);
    return resolveToken(ref[1], palette, shared, depth + 1);
  }
  const color = parseColor(raw);
  if (!color) throw new Error(`theme.css: ${name} (${raw}) is not a plain color`);
  return color;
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

const TEXT = 4.5;
const GLYPH = 3;
const SURFACES = ['--bg', '--bg-elevated'];

/** What a token is drawn on: a surface, or a tint of a hue over a surface. */
const on = (surface) => ({ surface });
const tint = (hue, pct, surface) => ({ hue, pct, surface });

/**
 * Every check: [label, foreground token, backgrounds, minimum].
 * Text gets 4.5:1; glyph-only and decorative tokens get 3:1.
 */
export function contrastChecks() {
  const checks = [];
  const onSurfaces = (group, tokens, min) => {
    for (const t of tokens) for (const s of SURFACES) checks.push([group, t, on(s), min]);
  };
  onSurfaces('Text', ['--text', '--text-secondary', '--muted', '--link'], TEXT);
  onSurfaces('Dim text', ['--muted-dim'], GLYPH);
  // docs/system/attention.md: failed, needs input, ready for review (text), working.
  onSurfaces('Attention states', ['--err', '--blocked', '--state-review', '--muted'], TEXT);
  // Ready for review's stripe and status glyph.
  onSurfaces('Attention glyphs', ['--accent'], GLYPH);
  onSurfaces('Status', ['--ok', '--warn', '--blocked', '--err', '--info', '--info-strong'], TEXT);
  onSurfaces('Awake glyph', ['--awake-glyph'], GLYPH);
  const prStates = ['draft', 'pending', 'approved', 'conflict', 'closed', 'merged', 'queued'];
  onSurfaces('PR labels', prStates.map((s) => `--pr-${s}`), TEXT);
  for (const s of prStates) {
    for (const surface of SURFACES) {
      checks.push(['PR label pills', `--pr-${s}-strong`, tint(`--pr-${s}`, 12, surface), TEXT]);
    }
  }
  onSurfaces('Diff counts', ['--diff-add', '--diff-del', '--git-modified'], TEXT);
  for (const bg of ['--diff-add-bg', '--diff-del-bg', '--diff-add-bg-strong', '--diff-del-bg-strong']) {
    checks.push(['Diff lines', '--text', { over: bg, surface: '--bg' }, TEXT]);
    checks.push(['Diff lines', '--syntax-text', { over: bg, surface: '--bg' }, TEXT]);
  }
  onSurfaces('Composer chips', ['--fast', '--plan', '--plan-strong'], TEXT);
  for (const t of [
    '--syntax-text',
    '--syntax-keyword',
    '--syntax-type',
    '--syntax-number',
    '--syntax-string',
    '--syntax-regexp',
    '--syntax-comment',
    '--syntax-meta',
    '--syntax-variable',
    '--syntax-attr',
    '--syntax-selector',
  ]) {
    checks.push(['Code', t, on('--bg'), TEXT]);
  }
  for (const [fg, bg, min] of [
    ['--on-accent', '--accent-dim', TEXT],
    ['--on-accent', '--accent-hover', TEXT],
    ['--on-accent', '--danger-fill', TEXT],
    ['--on-accent', '--danger-fill-hover', TEXT],
    ['--inverse-fg', '--inverse-bg', TEXT],
    ['--inverse-fg', '--inverse-bg-hover', TEXT],
    ['--awake-ink', '--awake', TEXT],
    ['--search-hit-fg', '--search-hit-bg', TEXT],
    ['--search-current-fg', '--search-current-bg', TEXT],
    ['--text', '--selection', TEXT],
    ['--text', '--accent-soft', TEXT],
    ['--term-fg', '--term-bg', TEXT],
    ['--term-muted', '--term-bg', TEXT],
    ['--term-dim', '--term-bg', GLYPH],
    ['--term-fg', '--term-menu-bg', TEXT],
  ]) {
    checks.push(['Fills', fg, on(bg), min]);
  }
  return checks;
}

function backgroundColor(bg, palette, shared) {
  const surface = resolveToken(bg.surface, palette, shared);
  if (bg.hue) {
    const hue = resolveToken(bg.hue, palette, shared);
    return composite([hue[0], hue[1], hue[2], bg.pct / 100], surface);
  }
  if (bg.over) return composite(resolveToken(bg.over, palette, shared), surface);
  return surface;
}

function describe(bg) {
  if (bg.hue) return `${bg.hue} ${bg.pct}% on ${bg.surface}`;
  if (bg.over) return `${bg.over} on ${bg.surface}`;
  return bg.surface;
}

/** Every check in both themes: { theme, group, fg, bg, ratio, min, ok }. */
export function contrastResults(parsed = parseThemeCss()) {
  const rows = [];
  for (const theme of ['dark', 'light']) {
    const palette = parsed[theme];
    for (const [group, fg, bg, min] of contrastChecks()) {
      const ratio = contrastRatio(
        composite(resolveToken(fg, palette, parsed.shared), backgroundColor(bg, palette, parsed.shared)),
        backgroundColor(bg, palette, parsed.shared),
      );
      rows.push({ theme, group, fg, bg: describe(bg), ratio, min, ok: ratio >= min });
    }
  }
  return rows;
}

export function contrastFailures(parsed) {
  return contrastResults(parsed)
    .filter((r) => !r.ok)
    .map((r) => `${r.theme}: ${r.fg} on ${r.bg} is ${r.ratio.toFixed(2)}:1 (needs ${r.min}:1)`);
}

/** Tokens one palette defines and the other does not. */
export function paletteMismatches(parsed = parseThemeCss()) {
  const out = [];
  for (const k of parsed.dark.keys()) if (!parsed.light.has(k)) out.push(`${k} is in dark but not light`);
  for (const k of parsed.light.keys()) if (!parsed.dark.has(k)) out.push(`${k} is in light but not dark`);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const rows = contrastResults();
  const md = process.argv.includes('--markdown');
  if (md) {
    console.log('| Theme | Group | Token | On | Ratio | Needs | |');
    console.log('|---|---|---|---|---:|---:|---|');
  }
  for (const r of rows) {
    const cells = [r.theme, r.group, r.fg, r.bg, `${r.ratio.toFixed(2)}:1`, `${r.min}:1`, r.ok ? 'ok' : 'FAIL'];
    console.log(md ? `| ${cells.join(' | ')} |` : cells.join('\t'));
  }
  const failed = rows.filter((r) => !r.ok).length;
  console.error(`${rows.length - failed}/${rows.length} pass`);
  process.exit(failed ? 1 : 0);
}
