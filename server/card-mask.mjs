// Pure-Node PNG generator for rounded-rectangle alpha masks and subtle card borders, cached under .cache/tmp/masks/.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { ROOT } from './config.mjs';

const MASK_DIR = path.join(ROOT, '.cache', 'tmp', 'masks');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, colorType, rawRows) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType; // 0 = grayscale, 6 = RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(rawRows, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Signed distance to a rounded rectangle of size (w, h) with corner radius r (negative = inside). */
function roundRectSdf(x, y, w, h, r) {
  const qx = Math.abs(x + 0.5 - w / 2) - (w / 2 - r);
  const qy = Math.abs(y + 0.5 - h / 2) - (h / 2 - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Ensure a cached rounded-rectangle alpha mask and subtle white border PNG exist for `w` x `h`.
 * Returns `{ maskPath, borderPath, radius }`.
 */
export function ensureCardMask(w, h, radius = Math.max(12, Math.round(Math.min(w, h) * 0.032))) {
  const iw = Math.max(2, Math.round(w));
  const ih = Math.max(2, Math.round(h));
  const r = Math.min(radius, Math.floor(Math.min(iw, ih) / 2) - 1);
  fs.mkdirSync(MASK_DIR, { recursive: true });
  const tag = `${iw}x${ih}-r${r}`;
  const maskPath = path.join(MASK_DIR, `mask-${tag}.png`);
  const borderPath = path.join(MASK_DIR, `border-${tag}.png`);
  if (fs.existsSync(maskPath) && fs.existsSync(borderPath)) return { maskPath, borderPath, radius: r };

  const maskRows = Buffer.allocUnsafe(ih * (1 + iw));
  const borderRows = Buffer.allocUnsafe(ih * (1 + iw * 4));
  const stroke = 1.6;
  for (let y = 0; y < ih; y++) {
    const mOff = y * (1 + iw);
    const bOff = y * (1 + iw * 4);
    maskRows[mOff] = 0;
    borderRows[bOff] = 0;
    for (let x = 0; x < iw; x++) {
      const d = roundRectSdf(x, y, iw, ih, r);
      const alpha = Math.max(0, Math.min(255, Math.round((0.5 - d) * 255)));
      maskRows[mOff + 1 + x] = alpha;

      // Subtle crisp border ring along the inside edge of the rounded rectangle.
      const bd = Math.abs(d + stroke * 0.5) - stroke * 0.5;
      const ba = Math.max(0, Math.min(1, 0.5 - bd));
      const p = bOff + 1 + x * 4;
      borderRows[p] = 255;
      borderRows[p + 1] = 255;
      borderRows[p + 2] = 255;
      borderRows[p + 3] = Math.round(ba * 58); // ~23% white
    }
  }
  fs.writeFileSync(maskPath, encodePng(iw, ih, 0, maskRows));
  fs.writeFileSync(borderPath, encodePng(iw, ih, 6, borderRows));
  return { maskPath, borderPath, radius: r };
}
