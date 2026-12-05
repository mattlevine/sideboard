#!/usr/bin/env node
/**
 * Style-token ratchet for the desktop renderer CSS.
 *
 * Colors and type sizes belong in the `:root` tokens (`--text`, `--muted`,
 * `--accent`, `--text-sm`, …). Raw literals outside `:root` are how the UI
 * drifts into seven pill styles and three greys. Existing literals are frozen
 * in scripts/css-tokens-baseline.json: a file may lose them, never gain them.
 *
 *   node scripts/check-css-tokens.mjs
 *   node scripts/check-css-tokens.mjs --write   # refresh the baseline after removing literals
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const STYLES = join(ROOT, 'apps/desktop/src/renderer/src/styles');
const BASELINE_PATH = join(ROOT, 'scripts/css-tokens-baseline.json');
const WRITE = process.argv.includes('--write');

const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/g;
const FONT_PX = /font-size:\s*\d+(?:\.\d+)?px/g;

/** Drop top-level `:root { … }` blocks — that is where tokens are defined. */
function stripRoot(css) {
  return css.replace(/(^|\n):root\s*\{[^}]*\}/g, '\n');
}

/** Only declaration lines count (`prop: value;`), not selectors or comments. */
function declarations(css) {
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return noComments
    .split('\n')
    .filter((line) => /:\s*\S/.test(line) && !/[{,]\s*$/.test(line))
    .join('\n');
}

function count(file) {
  const css = declarations(stripRoot(readFileSync(file, 'utf8')));
  return {
    colors: (css.match(COLOR) ?? []).length,
    fontPx: (css.match(FONT_PX) ?? []).length,
  };
}

const files = readdirSync(STYLES)
  .filter((name) => name.endsWith('.css'))
  .map((name) => join(STYLES, name));

const current = {};
for (const file of files) current[relative(ROOT, file)] = count(file);

if (WRITE) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
  console.log(`wrote ${relative(ROOT, BASELINE_PATH)} (${files.length} files)`);
  process.exit(0);
}

let baseline = {};
try {
  baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
} catch {
  baseline = {};
}

const failures = [];
for (const [rel, now] of Object.entries(current)) {
  const was = baseline[rel] ?? { colors: 0, fontPx: 0 };
  if (now.colors > was.colors) {
    failures.push(`${rel}: raw colors ${was.colors} → ${now.colors}. Use a :root token (var(--text), var(--muted), var(--accent), …).`);
  }
  if (now.fontPx > was.fontPx) {
    failures.push(`${rel}: raw font-size px ${was.fontPx} → ${now.fontPx}. Use var(--text-xs … --text-xl).`);
  }
}

if (failures.length) {
  console.error(failures.join('\n'));
  console.error('Fix the new literal, or run with --write only after removing old ones.');
  process.exit(1);
}
const total = Object.values(current).reduce((n, c) => n + c.colors + c.fontPx, 0);
console.log(`ok: ${files.length} CSS files, ${total} frozen literals`);
