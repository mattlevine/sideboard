/**
 * Before/after pairs from `computer_use capture`, for `upload.mjs evidence`.
 *
 * Mirrors core, which this plain node script cannot import:
 * the file name and pairing in `packages/core/src/computer-use/evidence.ts`,
 * and the pixel check (`visibleChange`) in `packages/core/src/computer-use/png.ts`.
 * `pr-images-upload.test.ts` runs `upload.mjs evidence` against core's
 * `listEvidencePairs` to keep the two in step.
 */
import { execFileSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';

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

/** GIF, JPEG, or WebP pixel size from its header, or null. */
function otherImageSize(bytes) {
  const ascii = (a, b) => bytes.toString('ascii', a, b);
  if (bytes.length >= 10 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  }
  if (bytes.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    const kind = ascii(12, 16);
    if (kind === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const b = bytes.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X') return { width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
    return null;
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length && bytes[offset] === 0xff) {
      const marker = bytes[offset + 1];
      const length = bytes.readUInt16BE(offset + 2);
      // SOF0–SOF15, except DHT (C4), JPG (C8), and DAC (CC).
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

/** An image's pixel size (PNG, GIF, JPEG, or WebP), or null when its header cannot be read. */
export function imageSize(bytes) {
  const size = pngSize(bytes) ?? otherImageSize(bytes);
  return size && size.width > 0 && size.height > 0 ? size : null;
}

/**
 * Refuse an image that could be a whole display: one whose size cannot be
 * read, or one exactly the size of a display. Every path that sends image
 * bytes off this Mac (`upload.mjs` upload and evidence) calls this first.
 */
export function assertWindowCapture(name, bytes, displays) {
  const size = imageSize(bytes);
  if (!size) throw new Error(`${name}: cannot read its size, so it cannot be checked for a full-display capture. Use a PNG window capture.`);
  if (matchesDisplay(size, displays)) {
    throw new Error(`${name} is ${size.width}×${size.height}, the size of a whole display. Only window captures go on a pull request: crop it to the app window.`);
  }
  return size;
}

/** True when an image is exactly one display's size in pixels: a full-display capture. */
export function matchesDisplay(size, displays) {
  return displays.some((d) => d.width === size.width && d.height === size.height);
}

/**
 * `SIDEBOARD_EXTRA_DISPLAY_SIZES` ("2560x1600,1920x1080") adds sizes for tests.
 * It only adds to this Mac's displays, so it cannot turn the check off.
 */
function extraDisplaySizes() {
  return String(process.env.SIDEBOARD_EXTRA_DISPLAY_SIZES ?? '')
    .split(',')
    .map((s) => /^(\d+)x(\d+)$/.exec(s.trim()))
    .filter(Boolean)
    .map((m) => ({ width: Number(m[1]), height: Number(m[2]) }));
}

/** Every display's size in pixels (frame × backing scale), or [] when it cannot be read. */
export function displaySizes() {
  return [...macDisplaySizes(), ...extraDisplaySizes()];
}

function macDisplaySizes() {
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

/** 8-bit RGB or RGBA, non-interlaced (what `screencapture` writes) → its pixels, or null for any other PNG. */
export function decodePng(bytes) {
  if (!pngSize(bytes)) return null;
  let offset = 8;
  let head = null;
  const data = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') head = { width: chunk.readUInt32BE(0), height: chunk.readUInt32BE(4), depth: chunk[8], color: chunk[9], interlace: chunk[12] };
    else if (type === 'IDAT') data.push(chunk);
    else if (type === 'IEND') break;
    offset += length + 12;
  }
  if (!head || head.depth !== 8 || head.interlace !== 0 || (head.color !== 2 && head.color !== 6)) return null;
  const bpp = head.color === 6 ? 4 : 3;
  const stride = head.width * bpp;
  let raw;
  try {
    raw = inflateSync(Buffer.concat(data));
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * head.height) return null;
  const out = Buffer.alloc(stride * head.height);
  for (let y = 0; y < head.height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= bpp ? out[dst + x - bpp] : 0;
      const up = y ? out[dst - stride + x] : 0;
      const upLeft = y && x >= bpp ? out[dst - stride + x - bpp] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      out[dst + x] = (raw[src + x] + add) & 255;
    }
  }
  return { width: head.width, height: head.height, bpp, pixels: out };
}

/** A changed region this thin and short is a blinking text caret, not a UI change. */
const CARET_MAX_WIDTH = 6;
const CARET_MAX_HEIGHT = 120;

/**
 * Whether the after shows a change from the before: the window size differs,
 * or a changed region bigger than a text caret. Null when either PNG cannot be
 * decoded (then only identical bytes count as no change).
 */
export function visibleChange(beforeBytes, afterBytes) {
  if (beforeBytes.equals(afterBytes)) return { changed: false, pixels: 0, box: null };
  const a = decodePng(beforeBytes);
  const b = decodePng(afterBytes);
  if (!a || !b) return null;
  if (a.width !== b.width || a.height !== b.height || a.bpp !== b.bpp) return { changed: true, pixels: null, box: null };
  let pixels = 0;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -1;
  let y1 = -1;
  for (let i = 0; i < a.pixels.length; i += a.bpp) {
    if (a.pixels.compare(b.pixels, i, i + a.bpp, i, i + a.bpp) === 0) continue;
    pixels++;
    const p = i / a.bpp;
    const x = p % a.width;
    const y = Math.floor(p / a.width);
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  if (!pixels) return { changed: false, pixels: 0, box: null };
  const box = { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
  const caret =
    (box.width <= CARET_MAX_WIDTH && box.height <= CARET_MAX_HEIGHT) || (box.height <= CARET_MAX_WIDTH && box.width <= CARET_MAX_HEIGHT);
  return { changed: !caret, pixels, box };
}

/** Hidden line that marks a label's evidence comment, so a later pair edits it instead of adding another. */
export function evidenceMarker(label) {
  return `<!-- sideboard-evidence:${evidenceSlug(label)} -->`;
}

/** The comment: the caption, then before and after side by side, then the label's marker. */
export function evidenceCommentBody(repo, commit, caption, [beforePath, afterPath], label) {
  const url = (path) => `https://github.com/${repo}/blob/${commit}/${path}?raw=true`;
  return `**${caption}**\n\n| Before | After |\n| --- | --- |\n| ![Before](${url(beforePath)}) | ![After](${url(afterPath)}) |\n\n${evidenceMarker(label)}\n`;
}

/** This person's newest comment carrying `marker` (`{ id, user, body }` from the issue comments API), or null. */
export function pickEvidenceComment(comments, marker, login) {
  const mine = comments.filter((c) => c?.user === login && String(c?.body ?? '').includes(marker));
  return mine.length ? mine.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a)) : null;
}
