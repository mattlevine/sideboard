import { inflateSync } from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type ScreenshotCapture = {
  pixelWidth: number;
  pixelHeight: number;
  /** PNG pixels per screen point (1 on a non-Retina display, 2 on a typical Mac). */
  scale: number;
};

/**
 * Pixel size and backing scale from a PNG `screencapture` wrote.
 * pHYs in pixels-per-meter becomes scale = dpi / 72. Missing pHYs is scale 1.
 */
export function pngPointSize(bytes: Buffer): ScreenshotCapture {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('screenshot is not a PNG');
  }
  let pixelWidth = 0;
  let pixelHeight = 0;
  let scale = 1;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = offset + 8;
    if (data + length > bytes.length) break;
    if (type === 'IHDR' && length >= 8) {
      pixelWidth = bytes.readUInt32BE(data);
      pixelHeight = bytes.readUInt32BE(data + 4);
    } else if (type === 'pHYs' && length >= 9 && bytes[data + 8] === 1) {
      const ppm = bytes.readUInt32BE(data);
      if (ppm > 0) scale = (ppm * 0.0254) / 72;
    } else if (type === 'IEND') {
      break;
    }
    offset = data + length + 4;
  }
  if (pixelWidth <= 0 || pixelHeight <= 0) throw new Error('screenshot PNG has no size');
  return { pixelWidth, pixelHeight, scale };
}

export function pointGeometry(info: ScreenshotCapture): {
  width: number;
  height: number;
  scale: number;
} {
  const raw = info.scale > 0 && Number.isFinite(info.scale) ? info.scale : 1;
  const scale = Math.round(raw * 100) / 100;
  return {
    width: Math.round(info.pixelWidth / scale),
    height: Math.round(info.pixelHeight / scale),
    scale,
  };
}

type DecodedPng = { width: number; height: number; bpp: number; pixels: Buffer };

/** 8-bit RGB or RGBA, non-interlaced (what `screencapture` writes) → its pixels, or null for any other PNG. */
export function decodePng(bytes: Buffer): DecodedPng | null {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIG)) return null;
  let head: { width: number; height: number; depth: number; color: number; interlace: number } | null = null;
  const data: Buffer[] = [];
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const chunk = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR' && length >= 13) {
      head = { width: chunk.readUInt32BE(0), height: chunk.readUInt32BE(4), depth: chunk[8]!, color: chunk[9]!, interlace: chunk[12]! };
    } else if (type === 'IDAT') data.push(chunk);
    else if (type === 'IEND') break;
    offset += length + 12;
  }
  if (!head || head.depth !== 8 || head.interlace !== 0 || (head.color !== 2 && head.color !== 6)) return null;
  const bpp = head.color === 6 ? 4 : 3;
  const stride = head.width * bpp;
  let raw: Buffer;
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
      const left = x >= bpp ? out[dst + x - bpp]! : 0;
      const up = y ? out[dst - stride + x]! : 0;
      const upLeft = y && x >= bpp ? out[dst - stride + x - bpp]! : 0;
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
      out[dst + x] = (raw[src + x]! + add) & 255;
    }
  }
  return { width: head.width, height: head.height, bpp, pixels: out };
}

/** A changed region this thin and short is a blinking text caret, not a UI change. */
const CARET_MAX_WIDTH = 6;
const CARET_MAX_HEIGHT = 120;

export type VisibleChange = {
  changed: boolean;
  /** Pixels that differ; null when the sizes differ. */
  pixels: number | null;
  box: { x: number; y: number; width: number; height: number } | null;
};

/**
 * Whether the after shows a UI change from the before: the window size
 * differs, or a changed region bigger than a text caret. Null when either PNG
 * cannot be decoded (then only identical bytes count as no change).
 * `.claude/skills/pr-images/evidence.mjs` mirrors this for the PR.
 */
export function visibleChange(beforeBytes: Buffer, afterBytes: Buffer): VisibleChange | null {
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
    (box.width <= CARET_MAX_WIDTH && box.height <= CARET_MAX_HEIGHT) ||
    (box.height <= CARET_MAX_WIDTH && box.width <= CARET_MAX_HEIGHT);
  return { changed: !caret, pixels, box };
}
