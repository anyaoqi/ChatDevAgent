const zlib = require('node:zlib');

const ICON_NAMES = Object.freeze([
  'status-running',
  'status-busy',
  'status-error',
  'status-stopped',
  'window',
  'settings',
  'restart',
  'stop',
  'start',
  'checkbox-off',
  'checkbox-on',
  'quit',
]);

const PALETTES = {
  light: {
    ink: [44, 46, 51],
    muted: [102, 106, 114],
    ok: [15, 123, 82],
    warn: [180, 83, 9],
    danger: [180, 35, 24],
    accent: [204, 61, 0],
    white: [255, 255, 255],
  },
  dark: {
    ink: [229, 231, 235],
    muted: [156, 163, 175],
    ok: [52, 211, 153],
    warn: [251, 191, 36],
    danger: [248, 113, 113],
    accent: [255, 98, 25],
    white: [255, 255, 255],
  },
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

function encodeRgbaToPng(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0;
    rgba.copy(raw, dst + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay || 1;
  const h = clamp01((pax * bax + pay * bay) / denom);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

function sdTriangle(px, py, p0x, p0y, p1x, p1y, p2x, p2y) {
  const e0x = p1x - p0x; const e0y = p1y - p0y;
  const e1x = p2x - p1x; const e1y = p2y - p1y;
  const e2x = p0x - p2x; const e2y = p0y - p2y;

  const v0x = px - p0x; const v0y = py - p0y;
  const v1x = px - p1x; const v1y = py - p1y;
  const v2x = px - p2x; const v2y = py - p2y;

  const t0 = clamp01((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y || 1));
  const t1 = clamp01((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y || 1));
  const t2 = clamp01((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y || 1));

  const pq0x = v0x - e0x * t0; const pq0y = v0y - e0y * t0;
  const pq1x = v1x - e1x * t1; const pq1y = v1y - e1y * t1;
  const pq2x = v2x - e2x * t2; const pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x) || 1;
  const d0 = pq0x * pq0x + pq0y * pq0y;
  const d1 = pq1x * pq1x + pq1y * pq1y;
  const d2 = pq2x * pq2x + pq2y * pq2y;
  const minD = Math.min(d0, d1, d2);
  const c0 = s * (v0x * e0y - v0y * e0x);
  const c1 = s * (v1x * e1y - v1y * e1x);
  const c2 = s * (v2x * e2y - v2y * e2x);
  const sign = (c0 > 0 && c1 > 0 && c2 > 0) ? -1 : 1;
  return Math.sqrt(minD) * sign;
}

/**
 * 在 [0, 16] 逻辑画板坐标中计算圆弧有向距离（角度使用标准 atan2，顺时针屏幕坐标）
 */
function sdArc(px, py, cx, cy, r, startRad, endRad) {
  const dx = px - cx;
  const dy = py - cy;
  let ang = Math.atan2(dy, dx);
  const twoPi = Math.PI * 2;
  const norm = (a) => ((a % twoPi) + twoPi) % twoPi;
  const a0 = norm(startRad);
  const span = norm(endRad - startRad);
  const rel = norm(ang - a0);
  if (rel <= span) {
    return Math.abs(Math.hypot(dx, dy) - r);
  }
  const sx = cx + r * Math.cos(startRad);
  const sy = cy + r * Math.sin(startRad);
  const ex = cx + r * Math.cos(endRad);
  const ey = cy + r * Math.sin(endRad);
  return Math.min(Math.hypot(px - sx, py - sy), Math.hypot(px - ex, py - ey));
}

function blendPixel(buf, idx, rgb, alpha) {
  if (alpha <= 0) return;
  const srcA = clamp01(alpha);
  const dstA = buf[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  buf[idx] = Math.round((rgb[0] * srcA + buf[idx] * dstA * (1 - srcA)) / outA);
  buf[idx + 1] = Math.round((rgb[1] * srcA + buf[idx + 1] * dstA * (1 - srcA)) / outA);
  buf[idx + 2] = Math.round((rgb[2] * srcA + buf[idx + 2] * dstA * (1 - srcA)) / outA);
  buf[idx + 3] = Math.round(outA * 255);
}

/**
 * 渲染高清晰度抗锯齿托盘菜单图标（输出直通 RGBA 像素缓冲区）
 */
function renderIconBitmap(name, size = 16, isDark = false) {
  if (!ICON_NAMES.includes(name)) {
    throw new Error(`未知的托盘菜单图标名称：${name}`);
  }
  const pal = isDark ? PALETTES.dark : PALETTES.light;
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.0 * (16 / size);
  const cov = (d) => clamp01(0.5 - d / aa);

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const x = ((px + 0.5) / size) * 16;
      const y = ((py + 0.5) / size) * 16;
      const idx = (py * size + px) * 4;

      if (name === 'status-running' || name === 'status-busy' || name === 'status-error') {
        const tone = name === 'status-running' ? pal.ok : (name === 'status-busy' ? pal.warn : pal.danger);
        const halo = cov(Math.abs(sdCircle(x, y, 8, 8, 5.4)) - 0.65);
        blendPixel(rgba, idx, tone, halo * 0.28);
        const dot = cov(sdCircle(x, y, 8, 8, 3.5));
        blendPixel(rgba, idx, tone, dot);
      } else if (name === 'status-stopped') {
        const ring = cov(Math.abs(sdCircle(x, y, 8, 8, 4.7)) - 0.72);
        blendPixel(rgba, idx, pal.muted, ring);
        const inner = cov(sdCircle(x, y, 8, 8, 1.8));
        blendPixel(rgba, idx, pal.muted, inner * 0.45);
      } else if (name === 'window') {
        const box = cov(Math.abs(sdRoundedBox(x, y, 8, 8, 5.6, 4.8, 1.6)) - 0.62);
        blendPixel(rgba, idx, pal.ink, box);
        const header = cov(sdSegment(x, y, 2.9, 5.8, 13.1, 5.8) - 0.55);
        blendPixel(rgba, idx, pal.ink, header * 0.75);
      } else if (name === 'settings') {
        const line1Left = cov(sdSegment(x, y, 2.3, 5.2, 8.2, 5.2) - 0.55);
        const line1Right = cov(sdSegment(x, y, 12.2, 5.2, 13.7, 5.2) - 0.55);
        const knob1Ring = cov(Math.abs(sdCircle(x, y, 10.2, 5.2, 1.9)) - 0.58);
        const line2Left = cov(sdSegment(x, y, 2.3, 10.8, 3.8, 10.8) - 0.55);
        const line2Right = cov(sdSegment(x, y, 7.8, 10.8, 13.7, 10.8) - 0.55);
        const knob2Ring = cov(Math.abs(sdCircle(x, y, 5.8, 10.8, 1.9)) - 0.58);
        blendPixel(rgba, idx, pal.ink, Math.max(line1Left, line1Right, line2Left, line2Right, knob1Ring, knob2Ring));
        const dot1 = cov(sdCircle(x, y, 10.2, 5.2, 0.85));
        const dot2 = cov(sdCircle(x, y, 5.8, 10.8, 0.85));
        blendPixel(rgba, idx, pal.accent, Math.max(dot1, dot2) * 0.9);
      } else if (name === 'restart') {
        const arc = cov(sdArc(x, y, 8, 8.2, 4.7, -0.45, 4.55) - 0.65);
        const arrowTop = cov(sdSegment(x, y, 12.4, 3.1, 12.3, 6.1) - 0.6);
        const arrowSide = cov(sdSegment(x, y, 9.4, 6.0, 12.3, 6.1) - 0.6);
        blendPixel(rgba, idx, pal.ink, Math.max(arc, arrowTop, arrowSide));
      } else if (name === 'stop') {
        const d = sdRoundedBox(x, y, 8, 8, 4.2, 4.2, 1.2);
        blendPixel(rgba, idx, pal.danger, cov(d));
      } else if (name === 'start') {
        const d = sdTriangle(x, y, 5.0, 3.5, 12.5, 8.0, 5.0, 12.5) - 0.55;
        blendPixel(rgba, idx, pal.ok, cov(d));
      } else if (name === 'checkbox-off') {
        const box = cov(Math.abs(sdRoundedBox(x, y, 8, 8, 5.0, 5.0, 1.6)) - 0.62);
        blendPixel(rgba, idx, pal.muted, box);
      } else if (name === 'checkbox-on') {
        const box = cov(sdRoundedBox(x, y, 8, 8, 5.5, 5.5, 1.8));
        blendPixel(rgba, idx, pal.accent, box);
        const ck1 = cov(sdSegment(x, y, 4.8, 8.1, 7.1, 10.4) - 0.72);
        const ck2 = cov(sdSegment(x, y, 7.1, 10.4, 11.3, 5.6) - 0.72);
        blendPixel(rgba, idx, pal.white, Math.max(ck1, ck2));
      } else if (name === 'quit') {
        const arc = cov(sdArc(x, y, 8, 8.5, 4.5, -0.78, 3.92) - 0.68);
        const stem = cov(sdSegment(x, y, 8, 2.3, 8, 7.5) - 0.68);
        blendPixel(rgba, idx, pal.danger, Math.max(arc, stem));
      }
    }
  }

  return rgba;
}

const iconCache = new Map();

function getTrayMenuIcon(name, isDark = false) {
  const key = `${name}:${isDark ? 'dark' : 'light'}`;
  const cached = iconCache.get(key);
  if (cached) return cached;

  const { nativeImage } = require('electron');
  const img = nativeImage.createEmpty();
  img.addRepresentation({
    scaleFactor: 1,
    width: 16,
    height: 16,
    buffer: encodeRgbaToPng(renderIconBitmap(name, 16, isDark), 16, 16),
  });
  img.addRepresentation({
    scaleFactor: 2,
    width: 32,
    height: 32,
    buffer: encodeRgbaToPng(renderIconBitmap(name, 32, isDark), 32, 32),
  });
  iconCache.set(key, img);
  return img;
}

module.exports = {
  ICON_NAMES,
  encodeRgbaToPng,
  renderIconBitmap,
  getTrayMenuIcon,
};
