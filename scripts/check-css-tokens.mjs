#!/usr/bin/env node
/**
 * Color and type-size ratchet for the desktop renderer.
 *
 * Colors live in one place: the dark and light palettes in
 * apps/desktop/src/renderer/src/styles/theme.css. Everywhere else uses tokens
 * (`var(--text)`, `var(--muted)`, `var(--accent)`, …), so Light and Dark both
 * work. This fails CI when:
 *
 * - a renderer CSS file gains a raw color (hex, rgb(), hsl(), or a named color
 *   like `white`) or a raw `font-size: Npx` outside theme.css;
 * - a renderer .ts/.tsx file gains a hex / rgb() / hsl() literal. A color that
 *   must stay fixed in both themes (a brand mark, a QR code, the white page of
 *   a sandboxed document) says so with a `theme-constant:` comment on that
 *   line or the line above;
 * - the dark and light palettes stop defining the same tokens;
 * - a palette change drops a text color below WCAG AA (scripts/theme-contrast.mjs).
 *
 * Existing literals are frozen in scripts/css-tokens-baseline.json: a file may
 * lose them, never gain them.
 *
 *   node scripts/check-css-tokens.mjs
 *   node scripts/check-css-tokens.mjs --write   # refresh the baseline after removing literals
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { countCssLiterals, countTsLiterals } from './color-literals.mjs';
import { contrastFailures, paletteMismatches, parseThemeCss } from './theme-contrast.mjs';

const ROOT = join(import.meta.dirname, '..');
const RENDERER = join(ROOT, 'apps/desktop/src/renderer/src');
const STYLES = join(RENDERER, 'styles');
const PALETTE_FILE = join(STYLES, 'theme.css');
const BASELINE_PATH = join(ROOT, 'scripts/css-tokens-baseline.json');
const WRITE = process.argv.includes('--write');

/** Scanner regression fixtures: expected counts, checked before the real scan. */
const FIXTURES = join(ROOT, 'scripts/fixtures/color-literals');
const FIXTURE_EXPECT = {
  'flagged.css': { colors: 6, fontPx: 1 },
  'allowed.css': { colors: 0, fontPx: 0 },
  'flagged.tsx.txt': { colors: 7, fontPx: 0 },
  'allowed.tsx.txt': { colors: 0, fontPx: 0 },
};

function selfTest() {
  const out = [];
  for (const [name, want] of Object.entries(FIXTURE_EXPECT)) {
    const text = readFileSync(join(FIXTURES, name), 'utf8');
    const got = name.endsWith('.css') ? countCssLiterals(text) : countTsLiterals(text);
    if (got.colors !== want.colors || got.fontPx !== want.fontPx) {
      out.push(`scanner fixture ${name}: found ${got.colors} colors / ${got.fontPx} px, expected ${want.colors} / ${want.fontPx}`);
    }
  }
  return out;
}

const countCss = (file) => countCssLiterals(readFileSync(file, 'utf8'));
const countTs = (file) => countTsLiterals(readFileSync(file, 'utf8'));

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const current = {};
for (const file of walk(RENDERER)) {
  if (file === PALETTE_FILE) continue;
  const rel = relative(ROOT, file);
  if (file.endsWith('.css')) current[rel] = countCss(file);
  else if (/\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file) && !file.endsWith('.d.ts')) {
    const c = countTs(file);
    if (c.colors) current[rel] = c;
  }
}

if (WRITE) {
  const kept = Object.fromEntries(
    Object.entries(current)
      .filter(([, c]) => c.colors || c.fontPx)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  writeFileSync(BASELINE_PATH, `${JSON.stringify(kept, null, 2)}\n`);
  console.log(`wrote ${relative(ROOT, BASELINE_PATH)} (${Object.keys(kept).length} files)`);
  process.exit(0);
}

let baseline = {};
try {
  baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
} catch {
  baseline = {};
}

const failures = selfTest();
for (const [rel, now] of Object.entries(current)) {
  const was = baseline[rel] ?? { colors: 0, fontPx: 0 };
  if (now.colors > was.colors) {
    failures.push(
      `${rel}: raw colors ${was.colors} → ${now.colors}. Use a theme.css token (var(--text), var(--muted), var(--accent), …), or add one to both palettes.`,
    );
  }
  if (now.fontPx > was.fontPx) {
    failures.push(`${rel}: raw font-size px ${was.fontPx} → ${now.fontPx}. Use var(--text-xs … --text-xl).`);
  }
}

const parsed = parseThemeCss();
for (const m of paletteMismatches(parsed)) failures.push(`theme.css: ${m}. Define every token in both palettes.`);
for (const f of contrastFailures(parsed)) failures.push(`theme.css contrast: ${f}`);

if (failures.length) {
  console.error(failures.join('\n'));
  console.error('Fix the new literal, or run with --write only after removing old ones.');
  process.exit(1);
}
const total = Object.values(current).reduce((n, c) => n + c.colors + c.fontPx, 0);
console.log(
  `ok: ${Object.keys(current).length} renderer files, ${total} frozen literals; ` +
    `${parsed.dark.size} palette tokens in both themes, contrast AA`,
);
