import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function sdfRoundedBox(px, py, bx, by, r) {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const half = size / 2;
  const aa = 1.1 / size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Normalized coords in [-1, 1]
      const nx = (x + 0.5 - half) / half;
      const ny = (y + 0.5 - half) / half;

      // Outer rounded tile
      const tileDist = sdfRoundedBox(nx, ny, 0.9, 0.9, 0.34);
      const tileAlpha = clamp(0.5 - tileDist / (aa * 2), 0, 1);

      if (tileAlpha <= 0) continue;

      // Subtle diagonal obsidian gradient
      const t = clamp((nx + ny + 2) / 4, 0, 1);
      let r = 18 + t * 14;
      let g = 22 + t * 16;
      let b = 30 + t * 18;

      // Subtle vermilion inner frame border
      const borderDist = Math.abs(sdfRoundedBox(nx, ny, 0.78, 0.78, 0.24)) - 0.045;
      const borderAlpha = clamp(0.5 - borderDist / (aa * 2), 0, 1) * 0.35;
      r = r * (1 - borderAlpha) + 255 * borderAlpha;
      g = g * (1 - borderAlpha) + 90 * borderAlpha;
      b = b * (1 - borderAlpha) + 38 * borderAlpha;

      // Arrow shaft (vertical bar)
      const shaftDist = sdfRoundedBox(nx, ny + 0.14, 0.12, 0.34, 0.06);
      // Arrow head (chevron triangle pointing down)
      const hy = ny - 0.06;
      const headInside = hy >= -0.04 && hy <= 0.36 && Math.abs(nx) <= (0.36 - hy) * 1.15;
      const headEdge = Math.max(
        -0.04 - hy,
        hy - 0.36,
        Math.abs(nx) - (0.36 - hy) * 1.15
      );
      const arrowDist = Math.min(shaftDist, headInside ? headEdge : Math.max(headEdge, 0.001));
      const arrowAlpha = clamp(0.5 - arrowDist / (aa * 2), 0, 1);

      // Bottom tray bar
      const trayDist = sdfRoundedBox(nx, ny - 0.52, 0.46, 0.085, 0.05);
      const trayAlpha = clamp(0.5 - trayDist / (aa * 2), 0, 1);

      // Vermilion arrow (#FF5A26)
      r = r * (1 - arrowAlpha) + 255 * arrowAlpha;
      g = g * (1 - arrowAlpha) + 90 * arrowAlpha;
      b = b * (1 - arrowAlpha) + 38 * arrowAlpha;

      // Crisp ivory tray (#F3F5F8)
      r = r * (1 - trayAlpha) + 243 * trayAlpha;
      g = g * (1 - trayAlpha) + 245 * trayAlpha;
      b = b * (1 - trayAlpha) + 248 * trayAlpha;

      const idx = (y * size + x) * 4;
      buf[idx] = Math.round(clamp(r, 0, 255));
      buf[idx + 1] = Math.round(clamp(g, 0, 255));
      buf[idx + 2] = Math.round(clamp(b, 0, 255));
      buf[idx + 3] = Math.round(clamp(tileAlpha * 255, 0, 255));
    }
  }

  return encodePng(size, size, buf);
}

const outDir = resolve(process.cwd(), 'public/icons');
mkdirSync(outDir, { recursive: true });

for (const size of [16, 48, 128]) {
  const png = renderIcon(size);
  const filePath = resolve(outDir, `icon-${size}.png`);
  writeFileSync(filePath, png);
  console.log(`Generated ${filePath} (${size}x${size}, ${png.length} bytes)`);
}
