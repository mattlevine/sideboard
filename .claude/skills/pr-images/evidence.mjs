/**
 * Before/after pairs from `computer_use capture`, for `upload.mjs evidence`.
 *
 * Mirrors core, which this plain node script cannot import:
 * the file name and pairing in `packages/core/src/computer-use/evidence.ts`.
 * `outbound-autonomy.test.ts` runs `upload.mjs evidence` against core's
 * `listEvidencePairs` to keep the two in step.
 */
import { execFileSync } from 'node:child_process';

export const EVIDENCE_DIR = '.context/evidence';
/** Folders evidence mode reads from, relative to the checkout. Anything else is refused. */
export const EVIDENCE_ROOTS = ['.context/evidence', '.context/cli'];

const FILE_RE = /^(\d{10,16})-([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-(before|after)\.png$/;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** `<epoch ms>-<label>-<before|after>.png` → its parts, or null. Same as core `parseEvidenceFileName`. */
export function parseEvidenceName(name) {
  const m = FILE_RE.exec(name);
  if (!m) return null;
  const at = Number(m[1]);
  if (!Number.isSafeInteger(at)) return null;
  return { at, label: m[2], side: m[3] };
}

/** Same pairing as core `pairEvidence`: newest pair first, each with a before and/or an after. */
export function pairShots(shots) {
  const sorted = [...shots].sort((a, b) => a.at - b.at || a.path.localeCompare(b.path));
  const open = new Map();
  const pairs = [];
  for (const shot of sorted) {
    let pair = open.get(shot.label);
    if (!pair || (shot.side === 'before' && pair.after)) {
      pair = { label: shot.label, before: null, after: null, at: shot.at };
      open.set(shot.label, pair);
      pairs.push(pair);
    }
    pair[shot.side] = shot;
    pair.at = shot.at;
  }
  return pairs.sort((a, b) => b.at - a.at);
}

/** The newest pair per label, newest label first. An older pair on a label is stale. */
export function latestPairs(pairs) {
  const seen = new Set();
  return pairs.filter((pair) => !seen.has(pair.label) && seen.add(pair.label));
}

/** `Review Tab` → `review-tab`. Same as core `evidenceLabel`, without its `window` default. */
export function evidenceSlug(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
}

/** `review-tab` → `Review tab`. Same as core `evidenceTitle`. */
export function evidenceTitle(label) {
  const words = String(label).replace(/-+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Window';
}

/** The caption (and the ask's question) for one label's pair. */
export function evidenceCaption(label) {
  return `${evidenceTitle(label)}: before and after`;
}

/** PNG pixel size from its IHDR chunk, or null when the bytes are not a PNG. */
export function pngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIG)) return null;
  if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/** True when an image is exactly one display's size in pixels: a full-display capture. */
export function matchesDisplay(size, displays) {
  return displays.some((d) => d.width === size.width && d.height === size.height);
}

/** Every display's size in pixels (frame × backing scale), or [] when it cannot be read. */
export function displaySizes() {
  if (process.platform !== 'darwin') return [];
  const script =
    "ObjC.import('AppKit');JSON.stringify(ObjC.unwrap($.NSScreen.screens).map(function(s){var f=s.frame,k=s.backingScaleFactor;return {width:Math.round(f.size.width*k),height:Math.round(f.size.height*k)}}))";
  try {
    const out = execFileSync('osascript', ['-l', 'JavaScript', '-e', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const parsed = JSON.parse(out.trim());
    return Array.isArray(parsed) ? parsed.filter((d) => d.width > 0 && d.height > 0) : [];
  } catch {
    return [];
  }
}

/** Where a visible change lives: the desktop renderer, the phone, the marketing site. */
export const UI_ROOTS = ['apps/desktop/src/renderer/', 'apps/mobile/', 'site/'];

/** A repo path whose change can show on screen (tests and docs never do). */
export function isUiPath(path) {
  const p = String(path).replace(/\\/g, '/');
  return UI_ROOTS.some((root) => p.startsWith(root)) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(p) && !p.endsWith('.md');
}

/**
 * Files this branch changed against `base` (committed, staged, unstaged, and
 * untracked), or null when the base cannot be resolved.
 */
export function changedFiles(cwd, base) {
  const run = (argv) => execFileSync('git', argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const mergeBase = run(['merge-base', base, 'HEAD']).trim();
    const tracked = run(['diff', '--name-only', mergeBase]);
    const untracked = run(['ls-files', '--others', '--exclude-standard']);
    return `${tracked}\n${untracked}`.split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/** The comment: the caption, then before and after side by side. */
export function evidenceCommentBody(repo, commit, caption, [beforePath, afterPath]) {
  const url = (path) => `https://github.com/${repo}/blob/${commit}/${path}?raw=true`;
  return `**${caption}**\n\n| Before | After |\n| --- | --- |\n| ![Before](${url(beforePath)}) | ![After](${url(afterPath)}) |\n`;
}
