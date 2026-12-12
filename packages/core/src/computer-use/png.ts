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
