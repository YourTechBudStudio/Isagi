#!/usr/bin/env node
/**
 * Deterministic generator and verifier for Isagi's web/PWA icons and favicons.
 *
 * Source of truth:
 * - Transparent brand mark: `apps/desktop/assets/app-icon-transparent.png`
 * - Dark canvas color: `--color-canvas` in `apps/web/src/styles.css`
 *
 * Usage:
 *   node apps/web/scripts/generate-pwa-icons.mjs          # regenerate PNGs in apps/web/public/
 *   node apps/web/scripts/generate-pwa-icons.mjs --check  # verify committed PNGs + manifest contracts
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(scriptDir, '..');
const repoRoot = path.resolve(webRoot, '../..');
const publicDir = path.join(webRoot, 'public');
const manifestPath = path.join(publicDir, 'manifest.webmanifest');
const stylesPath = path.join(webRoot, 'src/styles.css');
const sourceMarkPath = path.join(repoRoot, 'apps/desktop/assets/app-icon-transparent.png');

/**
 * Soft Catppuccin Latte recoloring for light-theme transparent favicons:
 * Teal #179299 -> Sapphire #209fb5 -> Lavender #7287fd -> soft Mauve #9d6ae0,
 * Peach #e67e45 for `_`, and Latte Text #4c4f69 for `>`.
 */
const SOFT_LATTE_PALETTE = {
  inkHex: '#4c4f69',
  peachHex: '#e67e45',
  ringStops: [
    { h: 175, hex: '#179299' },
    { h: 198, hex: '#209fb5' },
    { h: 222, hex: '#7287fd' },
    { h: 275, hex: '#9d6ae0' },
  ],
  textureStrength: 0.22,
};

const GENERATED_ICONS = [
  { file: 'icon-maskable-512.png', size: 512, fillRatio: 0.66, theme: 'dark', opaque: true },
  { file: 'icon-512.png', size: 512, fillRatio: 0.86, theme: 'dark', opaque: false },
  { file: 'favicon-192x192.png', size: 192, fillRatio: 0.88, theme: 'dark', opaque: false },
  { file: 'favicon-32x32.png', size: 32, fillRatio: 0.9, theme: 'dark', opaque: false },
  { file: 'favicon-light-192x192.png', size: 192, fillRatio: 0.88, theme: 'light', opaque: false },
  { file: 'favicon-light-32x32.png', size: 32, fillRatio: 0.9, theme: 'light', opaque: false },
];

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function readPng(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buf.subarray(0, 8).equals(sig)) {
    throw new Error(`Not a PNG file: ${filePath}`);
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp || bitDepth !== 8) {
    throw new Error(
      `Unsupported PNG format (colorType=${colorType}, bitDepth=${bitDepth}) in ${filePath}`,
    );
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = Buffer.alloc(width * height * 4);
  const prev = Buffer.alloc(stride);
  const curr = Buffer.alloc(stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowOffset = y * (stride + 1) + 1;
    for (let i = 0; i < stride; i++) {
      const x = raw[rowOffset + i];
      const a = i >= bpp ? curr[i - bpp] : 0;
      const b = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let val = x;
      if (filter === 1) val = x + a;
      else if (filter === 2) val = x + b;
      else if (filter === 3) val = x + ((a + b) >> 1);
      else if (filter === 4) val = x + paeth(a, b, c);
      curr[i] = val & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      pixels[o] = curr[x * bpp];
      pixels[o + 1] = curr[x * bpp + 1];
      pixels[o + 2] = curr[x * bpp + 2];
      pixels[o + 3] = bpp === 4 ? curr[x * bpp + 3] : 255;
    }
    curr.copy(prev);
  }
  return { width, height, colorType, pixels };
}

function encodePng(width, height, pixels, { opaque = false } = {}) {
  const bpp = opaque ? 3 : 4;
  const colorType = opaque ? 2 : 6;
  const raw = Buffer.alloc(height * (width * bpp + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * bpp + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4;
      const dst = rowStart + 1 + x * bpp;
      raw[dst] = pixels[src];
      raw[dst + 1] = pixels[src + 1];
      raw[dst + 2] = pixels[src + 2];
      if (!opaque) raw[dst + 3] = pixels[src + 3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const compressed = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function hexToRgb(hex) {
  const n = Number.parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function readCanvasHex() {
  const css = fs.readFileSync(stylesPath, 'utf8');
  const match = css.match(/--color-canvas:\s*(#[0-9a-fA-F]{6})\s*;/);
  if (!match) {
    throw new Error(`Could not find --color-canvas in ${stylesPath}`);
  }
  return match[1].toLowerCase();
}

function rgbToHue(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return h * 60;
}

function sampleHueGradient(hue, stops) {
  if (hue <= stops[0].h) return stops[0].rgb;
  if (hue >= stops[stops.length - 1].h) return stops[stops.length - 1].rgb;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (hue >= a.h && hue <= b.h) {
      const t = (hue - a.h) / (b.h - a.h);
      return [
        a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t,
        a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t,
        a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t,
      ];
    }
  }
  return stops[stops.length - 1].rgb;
}

function applyLattePalette(src, palette) {
  const ink = hexToRgb(palette.inkHex);
  const peach = hexToRgb(palette.peachHex);
  const stops = palette.ringStops.map((s) => ({ h: s.h, rgb: hexToRgb(s.hex) }));

  const out = Buffer.alloc(src.pixels.length);
  for (let i = 0; i < src.pixels.length; i += 4) {
    const a = src.pixels[i + 3];
    if (a === 0) continue;
    const r = src.pixels[i];
    const g = src.pixels[i + 1];
    const b = src.pixels[i + 2];

    const chroma = (Math.max(r, g, b) - Math.min(r, g, b)) / 255;
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const hue = rgbToHue(r, g, b);

    const colorWeight = Math.min(1, Math.max(0, (chroma - 0.12) / 0.12));
    const isWarm = hue < 80 || hue > 330;
    const tex = (lum - 0.78) * palette.textureStrength;
    const targetColor = isWarm ? peach : sampleHueGradient(hue, stops);

    const modulate = (rgb, shift) => [
      Math.min(255, Math.max(0, rgb[0] + shift * 255)),
      Math.min(255, Math.max(0, rgb[1] + shift * 255)),
      Math.min(255, Math.max(0, rgb[2] + shift * 255)),
    ];

    const inkMod = modulate(ink, (0.9 - lum) * 0.28);
    const colMod = modulate(targetColor, tex);

    out[i] = Math.round(inkMod[0] * (1 - colorWeight) + colMod[0] * colorWeight);
    out[i + 1] = Math.round(inkMod[1] * (1 - colorWeight) + colMod[1] * colorWeight);
    out[i + 2] = Math.round(inkMod[2] * (1 - colorWeight) + colMod[2] * colorWeight);
    out[i + 3] = a;
  }
  return { width: src.width, height: src.height, pixels: out };
}

function findAlphaBbox(img, threshold = 8) {
  let minX = img.width;
  let minY = img.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      if (img.pixels[(y * img.width + x) * 4 + 3] >= threshold) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, minY, maxX, maxY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function renderIconPixels(src, size, { fillRatio, bg = null }) {
  const bbox = findAlphaBbox(src);
  const srcSpan = Math.max(bbox.w, bbox.h);
  const srcCenterX = bbox.minX + bbox.w / 2;
  const srcCenterY = bbox.minY + bbox.h / 2;
  const scale = srcSpan / (size * fillRatio);
  const dstCenter = size / 2;
  const out = Buffer.alloc(size * size * 4);

  for (let dy = 0; dy < size; dy++) {
    const sy0 = srcCenterY + (dy - dstCenter) * scale;
    const sy1 = srcCenterY + (dy + 1 - dstCenter) * scale;
    const yStart = Math.max(0, Math.floor(sy0));
    const yEnd = Math.min(src.height - 1, Math.floor(sy1));

    for (let dx = 0; dx < size; dx++) {
      const sx0 = srcCenterX + (dx - dstCenter) * scale;
      const sx1 = srcCenterX + (dx + 1 - dstCenter) * scale;
      const xStart = Math.max(0, Math.floor(sx0));
      const xEnd = Math.min(src.width - 1, Math.floor(sx1));

      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      const totalArea = (sx1 - sx0) * (sy1 - sy0);

      for (let sy = yStart; sy <= yEnd; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        if (wy <= 0) continue;
        for (let sx = xStart; sx <= xEnd; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const o = (sy * src.width + sx) * 4;
          const a = src.pixels[o + 3] / 255;
          pr += src.pixels[o] * a * w;
          pg += src.pixels[o + 1] * a * w;
          pb += src.pixels[o + 2] * a * w;
          pa += a * w;
        }
      }

      const alpha = Math.min(1, pa / totalArea);
      const r = alpha > 1e-6 ? pr / pa : 0;
      const g = alpha > 1e-6 ? pg / pa : 0;
      const b = alpha > 1e-6 ? pb / pa : 0;
      const dstO = (dy * size + dx) * 4;

      if (bg) {
        out[dstO] = Math.round(r * alpha + bg[0] * (1 - alpha));
        out[dstO + 1] = Math.round(g * alpha + bg[1] * (1 - alpha));
        out[dstO + 2] = Math.round(b * alpha + bg[2] * (1 - alpha));
        out[dstO + 3] = 255;
      } else {
        out[dstO] = Math.round(Math.min(255, Math.max(0, r)));
        out[dstO + 1] = Math.round(Math.min(255, Math.max(0, g)));
        out[dstO + 2] = Math.round(Math.min(255, Math.max(0, b)));
        out[dstO + 3] = Math.round(Math.min(255, Math.max(0, alpha * 255)));
      }
    }
  }
  return out;
}

function buildExpectedIcons() {
  const canvasHex = readCanvasHex();
  const canvasRgb = hexToRgb(canvasHex);
  const darkSrc = readPng(sourceMarkPath);
  const lightSrc = applyLattePalette(darkSrc, SOFT_LATTE_PALETTE);

  const outputs = new Map();
  for (const spec of GENERATED_ICONS) {
    const src = spec.theme === 'light' ? lightSrc : darkSrc;
    const pixels = renderIconPixels(src, spec.size, {
      fillRatio: spec.fillRatio,
      bg: spec.opaque ? canvasRgb : null,
    });
    outputs.set(spec.file, {
      width: spec.size,
      height: spec.size,
      colorType: spec.opaque ? 2 : 6,
      opaque: spec.opaque,
      pixels,
    });
  }
  return { canvasHex, outputs };
}

function generatePwaIcons() {
  const { outputs } = buildExpectedIcons();
  for (const [file, icon] of outputs) {
    const png = encodePng(icon.width, icon.height, icon.pixels, { opaque: icon.opaque });
    fs.writeFileSync(path.join(publicDir, file), png);
  }
  return [...outputs.keys()];
}

function verifyPwaIcons() {
  const errors = [];
  const { canvasHex, outputs } = buildExpectedIcons();
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  if (manifest.background_color?.toLowerCase() !== canvasHex) {
    errors.push(
      `manifest background_color (${manifest.background_color}) does not match --color-canvas (${canvasHex})`,
    );
  }
  if (manifest.theme_color?.toLowerCase() !== canvasHex) {
    errors.push(
      `manifest theme_color (${manifest.theme_color}) does not match --color-canvas (${canvasHex})`,
    );
  }

  const decodedIcons = new Map();
  for (const [file, expected] of outputs) {
    const filePath = path.join(publicDir, file);
    if (!fs.existsSync(filePath)) {
      errors.push(`Missing generated icon: apps/web/public/${file}`);
      continue;
    }
    const actual = readPng(filePath);
    decodedIcons.set(file, actual);
    if (
      actual.width !== expected.width ||
      actual.height !== expected.height ||
      actual.colorType !== expected.colorType ||
      !actual.pixels.equals(expected.pixels)
    ) {
      errors.push(
        `apps/web/public/${file} is out of date with apps/desktop/assets/app-icon-transparent.png. Run: pnpm --filter @isagi/web icons:generate`,
      );
    }
  }

  for (const icon of manifest.icons ?? []) {
    const rel = icon.src.replace(/^\//, '');
    const filePath = path.join(publicDir, rel);
    if (!fs.existsSync(filePath)) {
      errors.push(`Manifest references missing icon: ${icon.src}`);
      continue;
    }
    const img = decodedIcons.get(rel) ?? readPng(filePath);
    const [w, h] = icon.sizes.split('x').map(Number);
    if (img.width !== w || img.height !== h) {
      errors.push(
        `Manifest icon ${icon.src} declared ${icon.sizes} but actual PNG is ${img.width}x${img.height}`,
      );
    }
  }

  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes('--check');
  if (checkOnly) {
    const errors = verifyPwaIcons();
    if (errors.length > 0) {
      for (const err of errors) console.error(`FAIL: ${err}`);
      process.exit(1);
    }
    console.log('All PWA icons and favicons verified.');
  } else {
    const files = generatePwaIcons();
    console.log(`Generated ${files.length} icons in apps/web/public/: ${files.join(', ')}`);
  }
}
