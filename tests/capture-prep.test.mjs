// Unit tests for client-side capture prep (lib/capture-prep): blur metric, perceptual hash,
// duplicate grouping, HEIC detection, JPEG size fallback, header size parsing, libheif decoding,
// the worker pool (with a fake Worker), EXIF reading/writing and the overlap-gap check.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

let m;
before(async () => {
  const result = await build({
    stdin: { contents: `export * from "./lib/capture-prep/metrics.ts"; export * from "./lib/capture-prep/heic.ts"; export * from "./lib/capture-prep/heif-decode.ts"; export * from "./lib/capture-prep/dimensions.ts"; export { WorkerPool } from "./lib/capture-prep/pool.ts"; export * from "./lib/capture-prep/confirm.ts"; export * from "./lib/capture-prep/any-signal.ts"; export * from "./lib/capture-prep/exif.ts"; export * from "./lib/capture-prep/overlap.ts"; export { MAX_IMAGE_BYTES } from "./lib/validation.ts";`, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral',
  });
  m = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
});

// ── helpers ──────────────────────────────────────────────────────────────────────────────
/** Deterministic PRNG (mulberry32). */
function rng(seed) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** A photo-like grayscale scene: overlapping shapes with edges plus fine texture. */
function scene(width, height, seed = 1) {
  const r = rng(seed), g = new Float32Array(width * height).fill(128);
  for (let k = 0; k < 120; k++) {
    const x0 = r() * width, y0 = r() * height, w = 4 + r() * width / 4, h = 4 + r() * height / 4, v = r() * 255;
    for (let y = Math.max(0, y0 | 0); y < Math.min(height, y0 + h); y++) for (let x = Math.max(0, x0 | 0); x < Math.min(width, x0 + w); x++) g[y * width + x] = v;
  }
  for (let i = 0; i < g.length; i++) g[i] = Math.min(255, Math.max(0, g[i] + (r() - 0.5) * 24));
  return g;
}
/** Separable Gaussian blur with clamped edges. */
function gaussian(gray, width, height, sigma) {
  const radius = Math.ceil(sigma * 3), kernel = [];
  for (let i = -radius; i <= radius; i++) kernel.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
  const sum = kernel.reduce((a, b) => a + b, 0), k = kernel.map(v => v / sum);
  const pass = (src, horizontal) => {
    const out = new Float32Array(src.length);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let i = -radius; i <= radius; i++) {
        const xx = horizontal ? Math.min(width - 1, Math.max(0, x + i)) : x, yy = horizontal ? y : Math.min(height - 1, Math.max(0, y + i));
        acc += src[yy * width + xx] * k[i + radius];
      }
      out[y * width + x] = acc;
    }
    return out;
  };
  return pass(pass(gray, true), false);
}
const hashOf = (gray, w, h) => m.dHash(gray, w, h);

// ── blur metric ─────────────────────────────────────────────────────────────────────────
test('toGrayscale uses Rec. 601 luma weights', () => {
  const gray = m.toGrayscale(new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 200, 200, 200, 255]), 4, 1);
  assert.deepEqual(Array.from(gray, v => Math.round(v * 1000) / 1000), [76.245, 149.685, 29.07, 200]);
});

test('laplacianVariance: flat is 0, checkerboard has the analytic value, tiny images are 0', () => {
  assert.equal(m.laplacianVariance(new Float32Array(36).fill(90), 6, 6), 0);
  const board = Float32Array.from({ length: 36 }, (_, i) => ((i % 6) + Math.floor(i / 6)) % 2 ? 255 : 0);
  // Every interior response is ±4·255 with equal counts, so the variance is (4·255)².
  assert.equal(m.laplacianVariance(board, 6, 6), 1020 * 1020);
  assert.equal(m.laplacianVariance(new Float32Array([1, 2, 3, 4]), 2, 2), 0);
});

test('blur metric separates a sharp scene from Gaussian-blurred copies (thresholds hold)', () => {
  const W = 512, H = 384, sharp = scene(W, H, 7);
  const s = m.laplacianVariance(sharp, W, H);
  const b1 = m.laplacianVariance(gaussian(sharp, W, H, 1), W, H);
  const b2 = m.laplacianVariance(gaussian(sharp, W, H, 2), W, H);
  assert.ok(s > m.BLUR_VARIANCE_MIN * 10, `sharp score ${s}`);
  // σ ≥ 1 px at analysis size (≈ σ 6 px on a 12 MP original) falls under the relative rule…
  assert.ok(b1 < s * m.BLUR_RELATIVE_FRACTION, `σ=1 ${b1} vs sharp ${s}`);
  // …and σ = 2 px under the absolute floor.
  assert.ok(b2 < m.BLUR_VARIANCE_MIN, `σ=2 ${b2}`);
  assert.ok(s > b1 && b1 > b2, 'monotonic in blur');
  // The rules flag exactly the blurred photos in a set of otherwise sharp photos of the scene.
  const sharpSet = Array.from({ length: 9 }, (_, i) => m.laplacianVariance(scene(W, H, 100 + i), W, H));
  assert.deepEqual(m.findBlurry([...sharpSet, b1, b2]), [9, 10]);
});

test('fitWithin downsizes to the analysis size and never upscales', () => {
  assert.deepEqual(m.fitWithin(4032, 3024), { width: 512, height: 384 });
  assert.deepEqual(m.fitWithin(3024, 4032), { width: 384, height: 512 });
  assert.deepEqual(m.fitWithin(300, 200), { width: 300, height: 200 });
});

// ── perceptual hash ─────────────────────────────────────────────────────────────────────
test('resizeArea averages exactly and preserves the mean for non-integer ratios', () => {
  const src = Float32Array.from([1, 3, 5, 7, 1, 3, 5, 7, 2, 2, 8, 8, 2, 2, 8, 8]);
  assert.deepEqual(Array.from(m.resizeArea(src, 4, 4, 2, 2)), [2, 6, 2, 8]);
  const g = scene(50, 30, 3), out = m.resizeArea(g, 50, 30, 9, 8);
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  assert.ok(Math.abs(mean(Array.from(out)) - mean(Array.from(g))) < 0.5);
});

test('dHash: gradients give all-ones / all-zeros; robust to brightness and resizing', () => {
  const W = 90, H = 80;
  const falling = Float32Array.from({ length: W * H }, (_, i) => 255 - (i % W) * 2);
  const rising = Float32Array.from({ length: W * H }, (_, i) => (i % W) * 2);
  assert.equal(hashOf(falling, W, H), 'ffffffffffffffff');
  assert.equal(hashOf(rising, W, H), '0000000000000000');
  const g = scene(256, 192, 11), h = hashOf(g, 256, 192);
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.equal(hashOf(g.map(v => v * 0.8 + 20), 256, 192), h, 'brightness/contrast change');
  const half = m.resizeArea(g, 256, 192, 128, 96);
  assert.ok(m.hammingDistance(hashOf(half, 128, 96), h) <= 2, 'downscaled copy');
  assert.ok(m.hammingDistance(hashOf(scene(256, 192, 12), 256, 192), h) > m.NEAR_DUPLICATE_MAX_DISTANCE, 'different scene');
});

test('hammingDistance counts differing bits and rejects mismatched hashes', () => {
  assert.equal(m.hammingDistance('0123456789abcdef', '0123456789abcdef'), 0);
  assert.equal(m.hammingDistance('ffffffffffffffff', '0000000000000000'), 64);
  assert.equal(m.hammingDistance('8000000000000001', '0000000000000000'), 2);
  assert.equal(m.hammingDistance('00000000000000f0', '0000000000000000'), 4);
  assert.throws(() => m.hammingDistance('ff', 'ffff'));
});

test('groupNearDuplicates uses complete linkage: every pair in a group is within the distance', () => {
  const a = '0000000000000000', b = '000000000000003f' /* 6 from a */, c = '0000000000000fff' /* 6 from b, 12 from a */, far = 'ffffffffffffffff';
  // b is close to both a and c, but a and c are 12 apart, so they never share a group (no chaining
  // through b). c comes first, so b joins c; a is left alone. Nulls and singletons are skipped.
  assert.deepEqual(m.groupNearDuplicates([far, c, null, a, b]), [[1, 4]]);
  assert.deepEqual(m.groupNearDuplicates([a, b, c]), [[0, 1]]);
  // A slow pan: each photo 4 bits from the next. Transitive grouping would merge all five.
  const pan = ['0000000000000000', '000000000000000f', '00000000000000ff', '0000000000000fff', '000000000000ffff'];
  assert.deepEqual(m.groupNearDuplicates(pan), [[0, 1], [2, 3]]);
  const groups = m.groupNearDuplicates(pan);
  for (const g of groups) for (const i of g) for (const j of g) assert.ok(m.hammingDistance(pan[i], pan[j]) <= m.NEAR_DUPLICATE_MAX_DISTANCE);
  assert.deepEqual(m.groupNearDuplicates([a, b], 5), []);
  assert.deepEqual(m.groupNearDuplicates([a, far, a, far]), [[0, 2], [1, 3]]);
  assert.deepEqual(m.groupNearDuplicates([]), []);
});

// ── report ──────────────────────────────────────────────────────────────────────────────
test('findBlurry applies the absolute floor always and the relative rule from 8 photos', () => {
  assert.deepEqual(m.findBlurry([10, 900, null, 49, 50]), [0, 3]);
  // Relative floor = median 1000 × 0.3 = 300.
  const set = [1000, 1000, 1000, 1000, 1000, 1000, 1000, 290, 310];
  assert.deepEqual(m.findBlurry(set), [7]);
  assert.deepEqual(m.findBlurry(set.slice(0, 6).concat(290)), [], 'too few photos for the relative rule');
});

test('buildPrepReport keeps the sharpest duplicate and counts usable photos', () => {
  // 30 sharp photos without a hash (e.g. still being checked) never join a group.
  const distinct = Array.from({ length: 30 }, () => ({ blur: 1000, hash: null }));
  const items = [
    { blur: 800, hash: 'ffff0000ffff0000' }, { blur: 1200, hash: 'ffff0000ffff0001' }, { blur: 900, hash: 'ffff0000ffff0003' },
    { blur: 20, hash: '00ff00ff00ff00ff' }, ...distinct,
  ];
  const r = m.buildPrepReport(items);
  assert.deepEqual(r.duplicateGroups, [[0, 1, 2]]);
  assert.deepEqual(r.blurry, [3]);
  assert.deepEqual(r.extraCopies, [0, 2], 'all but the sharpest (index 1) of the group');
  assert.deepEqual(r.redundant, [0, 2, 3]);
  assert.equal(r.usable, items.length - 3);
  assert.equal(r.fewPhotos, false);
  assert.equal(m.buildPrepReport(items.slice(0, 32)).fewPhotos, true);
});

// ── HEIC ────────────────────────────────────────────────────────────────────────────────
const ftyp = (major, ...compatible) => {
  const brands = [major, '\0\0\0\0', ...compatible];
  const size = 8 + brands.length * 4, bytes = new Uint8Array(size + 8);
  new DataView(bytes.buffer).setUint32(0, size);
  bytes.set(Buffer.from('ftyp' + brands.join(''), 'latin1'), 4);
  return bytes;
};

test('HEIC detection by extension, MIME type and leading bytes', () => {
  assert.ok(m.hasHeicExtension('IMG_0001.HEIC') && m.hasHeicExtension('a.heif') && m.hasHeicExtension('x.hif'));
  assert.ok(!m.hasHeicExtension('heic.jpg'));
  assert.ok(m.isHeicMime('image/HEIC') && m.isHeicMime('image/heif-sequence') && !m.isHeicMime('image/avif'));
  assert.equal(m.classifyByNameAndType('IMG_0001.HEIC', ''), 'heic', 'iPhone files often have no MIME type');
  assert.equal(m.classifyByNameAndType('photo', 'image/heic'), 'heic');
  assert.equal(m.classifyByNameAndType('a.jpg', 'image/jpeg'), 'not-heic');
  assert.equal(m.classifyByNameAndType('photo', ''), 'unknown');
  assert.equal(m.sniffHeic(ftyp('heic', 'mif1', 'heic')), true);
  assert.equal(m.sniffHeic(ftyp('mif1', 'mif1', 'heic')), true, 'generic major brand with HEVC compatible brand');
  assert.equal(m.sniffHeic(ftyp('mif1', 'mif1', 'avif')), false, 'AVIF is not HEIC');
  assert.equal(m.sniffHeic(ftyp('avif', 'mif1')), false);
  assert.equal(m.sniffHeic(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), false);
  assert.equal(m.sniffHeic(new Uint8Array(8)), false);
  assert.equal(m.sniffHeic(new Uint8Array(readFileSync('tests/fixtures/rotated-90cw.heic').subarray(0, 64))), true);
});

test('jpegName keeps the original extension so it cannot clash with a real JPEG of the same stem', () => {
  assert.equal(m.jpegName('IMG_0001.HEIC'), 'IMG_0001.heic.jpg');
  assert.equal(m.jpegName('my.trip.heif'), 'my.trip.heif.jpg');
  assert.equal(m.jpegName('noext'), 'noext.jpg');
  assert.equal(m.jpegName('.heic'), 'photo.heic.jpg');
});

test('uniqueName / convertedNames: converted photos get distinct names; re-adding the same HEIC still de-duplicates', () => {
  // A HEIC plus a different-size JPEG of the same stem, in one batch and across adds.
  const heic = { name: m.jpegName('IMG_0001.HEIC'), size: 200, converted: true };
  const real = { name: 'IMG_0001.jpg', size: 100, converted: false };
  assert.deepEqual(m.convertedNames([], [real, heic]), ['IMG_0001.jpg', 'IMG_0001.heic.jpg']);
  assert.deepEqual(m.convertedNames([{ name: 'IMG_0001.jpg', size: 100 }], [heic]), ['IMG_0001.heic.jpg']);
  // Re-adding the same HEIC: same name and size as the selected copy, so Studio's name + size check drops it.
  const selected = [{ name: 'IMG_0001.jpg', size: 100 }, { name: 'IMG_0001.heic.jpg', size: 200 }];
  assert.deepEqual(m.convertedNames(selected, [heic]), ['IMG_0001.heic.jpg']);
  // A different photo already holds the name (e.g. IMG_0001.HEIC and IMG_0001.heic from two folders).
  const other = { name: 'IMG_0001.heic.jpg', size: 300, converted: true };
  assert.deepEqual(m.convertedNames(selected, [other]), ['IMG_0001.heic (2).jpg']);
  assert.deepEqual(m.convertedNames([], [heic, other, { ...other, size: 400 }]), ['IMG_0001.heic.jpg', 'IMG_0001.heic (2).jpg', 'IMG_0001.heic (3).jpg']);
  // A non-HEIC file anywhere in the batch counts as taken.
  assert.deepEqual(m.convertedNames([], [heic, { name: 'IMG_0001.heic.jpg', size: 5, converted: false }]), ['IMG_0001.heic (2).jpg', 'IMG_0001.heic.jpg']);
  // After Studio's name + size de-duplication, every remaining name is unique, so the upload and
  // resume matcher (name, size) maps each manifest row to exactly one file.
  const batch = [heic, other, real], names = m.convertedNames(selected, batch);
  const kept = new Map([...selected, ...batch.map((f, i) => ({ name: names[i], size: f.size }))].map(f => [`${f.name}:${f.size}`, f.name]));
  assert.deepEqual([...kept.values()].sort(), ['IMG_0001.heic (2).jpg', 'IMG_0001.heic.jpg', 'IMG_0001.jpg']);
  assert.equal(m.uniqueName('noext', 1, new Map([['noext', new Set([2])]])), 'noext (2)');
});

test('nextEncodeAttempt walks the quality ladder, then downscales, then gives up', () => {
  const L = m.MAX_IMAGE_BYTES;
  assert.equal(m.JPEG_QUALITY, 0.92);
  assert.deepEqual(m.nextEncodeAttempt({ quality: 0.92, scale: 1, bytes: L }), { kind: 'done' });
  assert.deepEqual(m.nextEncodeAttempt({ quality: 0.92, scale: 1, bytes: L + 1 }), { kind: 'retry', next: { quality: 0.85, scale: 1 } });
  assert.deepEqual(m.nextEncodeAttempt({ quality: 0.75, scale: 1, bytes: L + 1 }), { kind: 'retry', next: { quality: 0.65, scale: 1 } });
  const d = m.nextEncodeAttempt({ quality: 0.65, scale: 1, bytes: 2 * L });
  assert.equal(d.kind, 'retry'); assert.equal(d.next.quality, 0.65);
  assert.ok(Math.abs(d.next.scale - Math.sqrt(0.5) * 0.95) < 1e-9);
  assert.ok(m.nextEncodeAttempt({ quality: 0.65, scale: 1, bytes: L * 1.05 }).next.scale <= 0.9, 'each downscale is at least 10%');
  assert.deepEqual(m.nextEncodeAttempt({ quality: 0.65, scale: 0.3, bytes: 3 * L }), { kind: 'give-up' });
  // Simulated encoder (size ∝ pixels × quality factor): a huge photo converges under the limit.
  const size = ({ quality, scale }) => 60e6 * scale * scale * (quality / 0.92) ** 3;
  let attempt = { quality: 0.92, scale: 1 }, steps = 0, decision;
  while ((decision = m.nextEncodeAttempt({ ...attempt, bytes: size(attempt) })).kind === 'retry') { attempt = decision.next; steps++; }
  assert.equal(decision.kind, 'done'); assert.ok(size(attempt) <= L && steps < 10 && attempt.scale >= m.MIN_DOWNSCALE);
});

test('libheif (separate glue + .wasm, as shipped) decodes the HEIC fixture upright (irot + crop applied)', async () => {
  // The same two files the app ships: Emscripten glue plus the .wasm passed in as wasmBinary.
  const require = createRequire(import.meta.url);
  const factory = require('libheif-js/libheif-wasm/libheif.js');
  const lib = await factory({ wasmBinary: readFileSync(require.resolve('libheif-js/libheif-wasm/libheif.wasm')) });
  // Stored 64×48 with "rotate 90° clockwise to display": upright it is 48×64 with red top-left,
  // green top-right and blue bottom-left.
  const { data, width, height } = await m.decodeHeif(lib, new Uint8Array(readFileSync('tests/fixtures/rotated-90cw.heic')));
  assert.deepEqual([width, height], [48, 64]);
  const px = (x, y) => Array.from(data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3));
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 12);
  assert.ok(near(px(2, 2), [220, 0, 0]), `top-left ${px(2, 2)}`);
  assert.ok(near(px(45, 2), [0, 200, 0]), `top-right ${px(45, 2)}`);
  assert.ok(near(px(2, 61), [0, 0, 255]), `bottom-left ${px(2, 61)}`);
  await assert.rejects(m.decodeHeif(lib, new Uint8Array(64)), m.HeifDecodeError);
  // Pixel cap: refused from libheif's reported size, before the RGBA buffer is allocated.
  await assert.rejects(m.decodeHeif(lib, new Uint8Array(readFileSync('tests/fixtures/rotated-90cw.heic')), 1000),
    e => e instanceof m.HeifTooLargeError && e.width * e.height === 48 * 64);
});

test('libheif-js private members used by decodeHeif still exist (fails on an upgrade that drops them)', async () => {
  // heif-decode.ts frees the native context itself via decoder.decoder + lib.heif_context_free,
  // neither of which is public libheif-js API. Keep the exact pin; re-check this test before bumping it.
  const require = createRequire(import.meta.url);
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).dependencies['libheif-js'], '1.23.5', 'exact pin');
  assert.equal(require('libheif-js/package.json').version, '1.23.5');
  const lib = await require('libheif-js/libheif-wasm/libheif.js')({ wasmBinary: readFileSync(require.resolve('libheif-js/libheif-wasm/libheif.wasm')) });
  assert.equal(typeof lib.HeifDecoder, 'function');
  assert.equal(typeof lib.heif_context_free, 'function');
  const decoder = new lib.HeifDecoder();
  assert.ok(Object.hasOwn(decoder, 'decoder'), 'HeifDecoder#decoder');
  assert.equal(decoder.decoder, null);
  const fixture = new Uint8Array(readFileSync('tests/fixtures/rotated-90cw.heic'));
  const images = decoder.decode(fixture);
  assert.equal(images.length, 1);
  assert.ok(decoder.decoder !== null && typeof decoder.decoder === 'object', 'the embind-wrapped native heif_context');
  images.forEach(image => image.free());
  lib.heif_context_free(decoder.decoder);
  decoder.decoder = null;
  // With the field cleared, the next decode allocates a fresh context instead of freeing ours twice.
  const again = decoder.decode(fixture);
  assert.equal(again.length, 1);
  again.forEach(image => image.free());
  lib.heif_context_free(decoder.decoder);
});

// ── header sizes (dimensions.ts) ──────────────────────────────────────────────────────────
const be32 = v => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const le32 = v => be32(v).reverse();
const be16 = v => [(v >>> 8) & 255, v & 255];
const le16 = v => be16(v).reverse();
function png(width, height) {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), ...Buffer.from('IHDR'), ...be32(width), ...be32(height), 8, 6, 0, 0, 0]);
}
/** A minimal JPEG header: SOI, optional APP1/EXIF with an orientation tag, SOF0, SOS. */
function jpeg(width, height, { orientation, little = false, fill = false, sof = 0xc0 } = {}) {
  const u16 = little ? le16 : be16, u32 = little ? le32 : be32;
  const parts = [0xff, 0xd8];
  if (fill) parts.push(0xff, 0xff); // fill bytes before a marker are legal
  if (orientation) {
    const tiff = [...Buffer.from(little ? 'II' : 'MM'), ...u16(42), ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(orientation), 0, 0, ...u32(0)];
    const payload = [...Buffer.from('Exif\0\0', 'latin1'), ...tiff];
    parts.push(0xff, 0xe1, ...be16(payload.length + 2), ...payload);
  }
  parts.push(0xff, 0xdb, ...be16(4), 0, 0); // a dummy DQT before the frame header
  parts.push(0xff, sof, ...be16(11), 8, ...be16(height), ...be16(width), 1, 1, 0x11, 0);
  parts.push(0xff, 0xda, ...be16(2));
  return new Uint8Array(parts);
}

test('pngSize reads IHDR; displaySize passes PNG through', () => {
  assert.deepEqual(m.pngSize(png(4032, 3024)), { width: 4032, height: 3024 });
  assert.deepEqual(m.displaySize(png(10, 20)), { width: 10, height: 20 });
  assert.equal(m.pngSize(png(4032, 3024).subarray(0, 20)), null, 'truncated');
  assert.equal(m.pngSize(new Uint8Array(32)), null);
});

test('jpegInfo reads the SOF size and EXIF orientation in both byte orders; displaySize swaps for 5–8', () => {
  assert.deepEqual(m.jpegInfo(jpeg(4032, 3024)), { width: 4032, height: 3024, orientation: 1 });
  assert.deepEqual(m.jpegInfo(jpeg(4032, 3024, { orientation: 6 })), { width: 4032, height: 3024, orientation: 6 });
  assert.deepEqual(m.jpegInfo(jpeg(4032, 3024, { orientation: 6, little: true })), { width: 4032, height: 3024, orientation: 6 });
  assert.deepEqual(m.jpegInfo(jpeg(800, 600, { orientation: 3, fill: true, sof: 0xc2 })), { width: 800, height: 600, orientation: 3 }, 'progressive, fill bytes');
  assert.deepEqual(m.displaySize(jpeg(4032, 3024, { orientation: 6 })), { width: 3024, height: 4032 });
  assert.deepEqual(m.displaySize(jpeg(4032, 3024, { orientation: 8, little: true })), { width: 3024, height: 4032 });
  assert.deepEqual(m.displaySize(jpeg(4032, 3024, { orientation: 3 })), { width: 4032, height: 3024 });
  // A real encoder's file (JFIF + big-endian EXIF, orientation 6, stored 64×48).
  const real = new Uint8Array(readFileSync('tests/fixtures/rotated-exif6.jpg'));
  assert.deepEqual(m.jpegInfo(real), { width: 64, height: 48, orientation: 6 });
  assert.deepEqual(m.displaySize(real), { width: 48, height: 64 });
});

test('header parsers return null for garbage, truncation and SOS before SOF', () => {
  const full = jpeg(4032, 3024, { orientation: 6 });
  assert.equal(m.jpegInfo(full.subarray(0, full.length - 20)), null, 'cut before the frame header');
  assert.equal(m.jpegInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2, 0xff, 0xc0, 0, 11, 8, 0, 10, 0, 10])), null);
  assert.equal(m.jpegInfo(new Uint8Array([0xff, 0xd8, 0x12, 0x34, 0, 0])), null, 'not a marker');
  const random = Uint8Array.from({ length: 4096 }, (_, i) => (i * 2654435761) >>> 24);
  for (const parse of [m.pngSize, m.jpegInfo, m.heicSize, m.displaySize]) {
    assert.equal(parse(random), null, parse.name);
    assert.equal(parse(new Uint8Array(0)), null, `${parse.name} empty`);
  }
});

test('heicSize reads the largest ispe box; megapixels rounds to 0.1', () => {
  // The fixture is coded 64×64, then cropped (clap) to 64×48 and rotated (irot). ispe is the coded
  // size, an upper bound on the decoded pixels, which is what the cap needs.
  assert.deepEqual(m.heicSize(new Uint8Array(readFileSync('tests/fixtures/rotated-90cw.heic'))), { width: 64, height: 64 });
  const ispe = (w, h) => [...be32(20), ...Buffer.from('ispe'), 0, 0, 0, 0, ...be32(w), ...be32(h)];
  // iPhone grid: 512×512 tiles plus the full 8064×6048 canvas.
  const grid = new Uint8Array([0, 0, 0, 0, ...ispe(512, 512), ...ispe(8064, 6048), ...ispe(512, 512)]);
  assert.deepEqual(m.heicSize(grid), { width: 8064, height: 6048 });
  assert.ok(8064 * 6048 <= m.MAX_DECODE_PIXELS, 'a 48 MP iPhone photo is allowed');
  assert.equal(m.megapixels({ width: 8064, height: 6048 }), 48.8);
  assert.equal(m.heicSize(new Uint8Array([0, 0, 0, 0, ...be32(99), ...Buffer.from('ispe'), 0, 0, 0, 0, ...be32(9e4), ...be32(9e4)])), null, 'wrong box size');
});

// ── worker pool ─────────────────────────────────────────────────────────────────────────────
/** A stand-in for Worker. `script(worker, message)` decides how it answers each posted job. */
class FakeWorker {
  constructor(script, { ready = true } = {}) {
    this.script = script; this.posted = []; this.terminated = false;
    // Real workers post "ready" once their module has loaded.
    if (ready) queueMicrotask(() => this.emit({ id: 0, type: 'ready' }));
  }
  postMessage(message) { this.posted.push(message); this.script?.(this, message); }
  terminate() { this.terminated = true; }
  emit(data) { if (!this.terminated) this.onmessage?.({ data }); }
  crash() { if (!this.terminated) this.onerror?.({ preventDefault() {} }); }
}
const MESSAGES = { crash: 'crashed', load: 'not loaded', timeout: 'timed out', cancelled: 'cancelled' };
function pool(script, { size = 1, timeoutMs = 1000, workerOptions, create } = {}) {
  const workers = [];
  const p = new m.WorkerPool(create ?? (() => { const w = new FakeWorker(script, workerOptions); workers.push(w); return w; }), { size, timeoutMs, idleMs: 5, messages: MESSAGES });
  return { p, workers };
}
const file = name => ({ name });
/** Answers after a macrotask: stage first, then done. */
const answer = (w, { id }) => setTimeout(() => { w.emit({ id, type: 'stage', stage: 'decoding' }); w.emit({ id, type: 'done', value: id }); }, 0);

test('WorkerPool: runs jobs, forwards stage messages, reuses idle workers and respects size', async () => {
  const { p, workers } = pool(answer, { size: 2 });
  const stages = [];
  const runs = [1, 2, 3].map(n => p.run(file(n), { onMessage: msg => stages.push(msg.stage) }));
  assert.deepEqual(p.stats, { idle: 0, running: 2, queued: 1 });
  const results = await Promise.all(runs);
  assert.deepEqual(results.map(r => r.type), ['done', 'done', 'done']);
  assert.deepEqual(stages, ['decoding', 'decoding', 'decoding']);
  assert.equal(workers.length, 2, 'the third job reused a worker');
  assert.deepEqual(p.stats, { idle: 2, running: 0, queued: 0 });
  p.terminate();
  assert.ok(workers.every(w => w.terminated));
});

test('WorkerPool.run never rejects when the Worker constructor or postMessage throws', async () => {
  const broken = pool(null, { size: 2, create: () => { throw new Error('blocked by CSP'); } }).p;
  const results = await Promise.all([1, 2, 3].map(n => broken.run(file(n))));
  for (const r of results) { assert.equal(r.type, 'error'); assert.equal(r.reason, 'load'); assert.match(r.message, /not loaded \(blocked by CSP\)/); }
  assert.deepEqual(broken.stats, { idle: 0, running: 0, queued: 0 });

  const { p, workers } = pool((w, msg) => { if (msg.file.name === 'bad') throw new Error('DataCloneError'); answer(w, msg); });
  const [bad, good] = await Promise.all([p.run(file('bad')), p.run(file('good'))]);
  assert.equal(bad.reason, 'load');
  assert.equal(good.type, 'done', 'the next photo still runs');
  assert.ok(workers[0].terminated, 'the worker that failed to accept the job is dropped');
  assert.deepEqual(p.stats, { idle: 1, running: 0, queued: 0 });
  p.terminate();
});

test('WorkerPool: the watchdog stops a hung job, frees the slot, and ignores its late answer', async () => {
  const { p, workers } = pool((w, msg) => { if (msg.file.name !== 'hang') answer(w, msg); }, { timeoutMs: 20 });
  const hung = p.run(file('hang')), next = p.run(file('ok'));
  const r = await hung;
  assert.deepEqual([r.type, r.reason, r.message], ['error', 'timeout', 'timed out']);
  assert.ok(workers[0].terminated);
  workers[0].onmessage?.({ data: { id: r.id, type: 'done' } }); // a late answer changes nothing
  assert.equal((await next).type, 'done');
  assert.equal(workers.length, 2, 'the queued job ran on a fresh worker');
  p.terminate();
});

test('WorkerPool: aborting drops a queued job, or terminates the worker of a running one', async () => {
  const { p, workers } = pool(() => {}); // never answers
  const running = new AbortController(), queued = new AbortController();
  const first = p.run(file(1), { signal: running.signal });
  const second = p.run(file(2), { signal: queued.signal });
  assert.deepEqual(p.stats, { idle: 0, running: 1, queued: 1 });
  queued.abort();
  assert.deepEqual(await second, { id: 2, type: 'error', message: 'cancelled', reason: 'cancelled' });
  assert.deepEqual(p.stats, { idle: 0, running: 1, queued: 0 });
  assert.equal(workers[0].terminated, false, 'cancelling a queued job leaves the running one alone');
  running.abort();
  assert.equal((await first).reason, 'cancelled');
  assert.ok(workers[0].terminated);
  assert.deepEqual(p.stats, { idle: 0, running: 0, queued: 0 });
  // Already aborted: resolves at once and never starts a worker.
  const done = new AbortController(); done.abort();
  assert.equal((await p.run(file(3), { signal: done.signal })).reason, 'cancelled');
  assert.equal(workers.length, 1);
  // Aborting after the result arrived is a no-op.
  const late = new AbortController();
  const { p: q } = pool(answer);
  assert.equal((await q.run(file(4), { signal: late.signal })).type, 'done');
  late.abort();
  assert.deepEqual(q.stats, { idle: 1, running: 0, queued: 0 });
  q.terminate(); p.terminate();
});

test('WorkerPool: tells a worker that never loaded from one that crashed, and drops crashed idle workers', async () => {
  // Errors before any message: the script never loaded.
  const unloaded = pool(w => setTimeout(() => w.crash(), 0), { workerOptions: { ready: false } }).p;
  const r1 = await unloaded.run(file(1));
  assert.deepEqual([r1.reason, r1.message], ['load', 'not loaded']);

  // Errors after "ready": a crash mid-job (typically out of memory).
  const crashing = pool(w => setTimeout(() => w.crash(), 0));
  const r2 = await crashing.p.run(file(2));
  assert.deepEqual([r2.reason, r2.message], ['crash', 'crashed']);
  assert.ok(crashing.workers[0].terminated);
  assert.deepEqual(crashing.p.stats, { idle: 0, running: 0, queued: 0 });

  // A worker that dies while idle is removed, so the next job gets a fresh one.
  const { p, workers } = pool(answer);
  assert.equal((await p.run(file(3))).type, 'done');
  assert.deepEqual(p.stats, { idle: 1, running: 0, queued: 0 });
  workers[0].crash();
  assert.deepEqual(p.stats, { idle: 0, running: 0, queued: 0 });
  assert.ok(workers[0].terminated);
  assert.equal((await p.run(file(4))).type, 'done');
  assert.equal(workers.length, 2);
  p.terminate(); unloaded.terminate(); crashing.p.terminate();
});

// ── review round 3 ──────────────────────────────────────────────────────────────────────────
// S18a (audit F11): conversion reads the whole HEIC into memory, so the source size is capped before any
// byte is read (the worker checks it first, and the Studio refuses the file with this message).
test('HEIC sources over 64 MB are refused before conversion', () => {
  assert.equal(m.MAX_HEIC_SOURCE_BYTES, 64 * 1024 * 1024);
  assert.equal(m.heicTooLarge({ size: 12 * 1024 * 1024 }), false, 'a 48 MP iPhone HEIC');
  assert.equal(m.heicTooLarge({ size: m.MAX_HEIC_SOURCE_BYTES }), false);
  assert.equal(m.heicTooLarge({ size: m.MAX_HEIC_SOURCE_BYTES + 1 }), true);
  assert.equal(m.HEIC_TOO_LARGE, 'Not converted: this HEIC file is over 64 MB. Export it as a JPEG and add it again.');
  const worker = readFileSync('lib/capture-prep/heic.worker.ts', 'utf8');
  const guard = worker.indexOf('if (heicTooLarge(file)) throw new ConversionError(HEIC_TOO_LARGE)');
  assert.ok(guard > 0 && guard < worker.indexOf('await file.slice('), 'the worker refuses before reading the file');
});

test('heicOverLimit: only HEICs that will actually be added use slots', () => {
  // JPEGs (null) never use a HEIC slot; with 2 slots, the third distinct HEIC is over.
  assert.deepEqual(m.heicOverLimit([null, null, 'a', null, 'b', 'c'], 2, new Set()), [false, false, false, false, false, true]);
  // A HEIC whose JPEG is already selected, and a repeat within the add, use no slot.
  assert.deepEqual(m.heicOverLimit(['a', 'b', 'a', 'c'], 1, new Set(['a'])), [false, false, false, true]);
  assert.deepEqual(m.heicOverLimit(['a', 'b', 'b'], 1, new Set()), [false, true, true], 'a repeat shares its first verdict and uses no slot');
  assert.deepEqual(m.heicOverLimit(['a', 'b'], 0, new Set()), [true, true]);
  assert.deepEqual(m.heicOverLimit(['a'], -3, new Set(['a'])), [false], 'already selected stays a no-op even when full');
});

test('withinDecodeLimit: 48 MP passes, just over 50 MP does not (also applied after a native decode)', () => {
  assert.equal(m.withinDecodeLimit({ width: 8064, height: 6048 }), true);
  assert.equal(m.withinDecodeLimit({ width: 10000, height: 5000 }), true);
  assert.equal(m.withinDecodeLimit({ width: 10000, height: 5001 }), false);
});

test('anySignal fires on any input and removes its listeners from the inputs when done', () => {
  const counts = new Map();
  /** An AbortController whose signal counts its listeners. */
  const tracked = () => {
    const controller = new AbortController(), signal = controller.signal;
    const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
    const handlers = new Set();
    counts.set(signal, () => handlers.size);
    signal.addEventListener = (type, fn, opts) => { handlers.add(fn); add(type, fn, opts); };
    signal.removeEventListener = (type, fn, opts) => { handlers.delete(fn); remove(type, fn, opts); };
    return controller;
  };
  const listening = (...controllers) => controllers.reduce((n, c) => n + counts.get(c.signal)(), 0);
  const a = tracked(), b = tracked();
  const first = m.anySignal([a.signal, b.signal]);
  assert.equal(first.signal.aborted, false);
  assert.equal(listening(a, b), 2);
  first.dispose();
  assert.equal(listening(a, b), 0, 'dispose() detaches from long-lived inputs');
  b.abort();
  assert.equal(first.signal.aborted, false, 'a disposed signal no longer follows its inputs');
  const c = tracked(), d = tracked();
  const second = m.anySignal([c.signal, d.signal]);
  c.abort();
  assert.equal(second.signal.aborted, true);
  assert.equal(listening(c, d), 0, 'firing detaches from the other inputs too');
  assert.equal(m.anySignal([b.signal]).signal.aborted, true, 'an already aborted input aborts at once');
});

test('standingConfirmation: drops removed photos, closes when empty, disabled or rechecking', () => {
  const [p1, p2, p3] = [{ n: 1 }, { n: 2 }, { n: 3 }];
  const pending = { opener: 'blurry', what: 'low detail or blurry', files: [p1, p2] };
  const settled = { disabled: false, checking: false };
  assert.equal(m.standingConfirmation(pending, [p1, p2, p3], settled), pending, 'unchanged while all are selected');
  assert.deepEqual(m.standingConfirmation(pending, [p2, p3], settled).files, [p2], 'a thumbnail removal shrinks the list');
  assert.equal(m.standingConfirmation(pending, [p3], settled), null, 'none left: closes');
  assert.equal(m.standingConfirmation(pending, [p1, p2], { disabled: true, checking: false }), null, 'upload started');
  assert.equal(m.standingConfirmation(pending, [p1, p2, p3], { disabled: false, checking: true }), null, 'photos added: findings change');
  assert.equal(m.standingConfirmation(null, [p1], settled), null);
});

test('focusAfterClose: cancel returns to the opener; otherwise the heading, unless focus is elsewhere', () => {
  assert.equal(m.focusAfterClose('cancel', { openerFocusable: true, focusLost: true }), 'opener');
  assert.equal(m.focusAfterClose('cancel', { openerFocusable: false, focusLost: true }), 'heading');
  assert.equal(m.focusAfterClose('remove', { openerFocusable: true, focusLost: true }), 'heading');
  assert.equal(m.focusAfterClose('invalidated', { openerFocusable: true, focusLost: true }), 'heading', 'never left on <body>');
  assert.equal(m.focusAfterClose('invalidated', { openerFocusable: true, focusLost: false }), null, 'an upload button keeps its focus');
});

// ── EXIF (exif.ts) ───────────────────────────────────────────────────────────────────────
const latin1 = s => [...Buffer.from(s, 'latin1')];
const isoBox = (type, body) => [...be32(8 + body.length), ...latin1(type), ...body];
const fullBox = (type, version, body) => isoBox(type, [version, 0, 0, 0, ...body]);
const infe = (version, id, type) => fullBox('infe', version, [...(version === 2 ? be16(id) : be32(id)), ...be16(0), ...latin1(type), 0]);
/** An iloc box with 4-byte offsets and lengths; `base` adds a 4-byte base offset, `indexSize` 4-byte extent indices (versions 1–2). */
function iloc(version, items, { base = false, indexSize = 0 } = {}) {
  const body = [0x44, (base ? 0x40 : 0) | indexSize, ...(version < 2 ? be16(items.length) : be32(items.length))];
  for (const item of items) {
    body.push(...(version < 2 ? be16(item.id) : be32(item.id)));
    if (version > 0) body.push(...be16(item.method ?? 0));
    body.push(...be16(item.dataRef ?? 0));
    if (base) body.push(...be32(item.base ?? 0));
    body.push(...be16(item.extents.length));
    for (const [offset, length] of item.extents) body.push(...(indexSize ? be32(0) : []), ...be32(offset), ...be32(length));
  }
  return fullBox('iloc', version, body);
}
/**
 * A HEIF file whose item 2 (type `exifType`) holds `item`, split into `parts` extents stored
 * last-first with filler in between (so joining must follow the extent order), in `mdat`
 * (construction method 0: file offsets) or `idat` (method 1). `patch` overrides item 2's iloc entry.
 */
function heifWithExif(item, { version = 0, infeVersion = 2, parts = 1, inIdat = false, base = 0, indexSize = 0, exifType = 'Exif', patch = {} } = {}) {
  const cuts = Array.from({ length: parts + 1 }, (_, k) => Math.round(k * item.length / parts));
  const chunks = cuts.slice(1).map((end, k) => item.subarray(cuts[k], end));
  const data = [], at = [];
  for (let k = parts - 1; k >= 0; k--) { data.push(0xee, 0xee, 0xee); at[k] = data.length; data.push(...chunks[k]); }
  const meta = origin => fullBox('meta', 0, [
    ...fullBox('hdlr', 0, [...be32(0), ...latin1('pict'), ...Array(12).fill(0), 0]),
    ...fullBox('iinf', 0, [...be16(2), ...infe(infeVersion, 1, 'hvc1'), ...infe(infeVersion, 2, exifType)]),
    ...iloc(version, [
      { id: 1, extents: [[0, 1]] },
      { id: 2, method: inIdat ? 1 : 0, base, extents: chunks.map((c, k) => [origin + at[k] - base, c.length]), ...patch },
    ], { base: base > 0, indexSize }),
    ...(inIdat ? isoBox('idat', data) : []),
  ]);
  const head = isoBox('ftyp', latin1('heic\0\0\0\0mif1heic'));
  if (inIdat) return new Uint8Array([...head, ...meta(0)]);
  const mdatBody = head.length + meta(0).length + 8;
  return new Uint8Array([...head, ...meta(mdatBody), ...isoBox('mdat', data)]);
}
/** IFD entry builders in one byte order; `pointer` refers to another IFD of the same `tiff()` call by index. */
const tiffTags = little => {
  const u16 = little ? le16 : be16, u32 = little ? le32 : be32;
  return {
    ascii: (tag, s) => ({ tag, type: 2, count: s.length + 1, bytes: [...latin1(s), 0] }),
    short: (tag, v) => ({ tag, type: 3, count: 1, bytes: u16(v) }),
    long: (tag, v) => ({ tag, type: 4, count: 1, bytes: u32(v) }),
    rational: (tag, ...values) => ({ tag, type: 5, count: values.length / 2, bytes: values.flatMap(u32) }),
    pointer: (tag, ifd) => ({ tag, type: 4, count: 1, ifd }),
  };
};
/** A TIFF structure whose IFD k holds `ifds[k]` (IFD 0 first), values over 4 bytes after the IFDs. */
function tiff(little, ifds) {
  const u16 = little ? le16 : be16, u32 = little ? le32 : be32;
  const starts = [];
  let p = 8;
  for (const entries of ifds) { starts.push(p); p += 2 + 12 * entries.length + 4; }
  const out = [...latin1(little ? 'II' : 'MM'), ...u16(42), ...u32(8)], data = [];
  for (const entries of ifds) {
    out.push(...u16(entries.length));
    for (const e of entries) {
      const bytes = e.ifd === undefined ? e.bytes : u32(starts[e.ifd]);
      out.push(...u16(e.tag), ...u16(e.type), ...u32(e.count));
      if (bytes.length <= 4) out.push(...bytes, ...Array(4 - bytes.length).fill(0));
      else { out.push(...u32(p + data.length)); data.push(...bytes, ...(bytes.length & 1 ? [0] : [])); }
    }
    out.push(...u32(0));
  }
  return new Uint8Array([...out, ...data]);
}
/** A phone-like EXIF TIFF: camera fields, an orientation, and a GPS IFD with distinctive values. */
function cameraTiff(little) {
  const t = tiffTags(little);
  return tiff(little, [
    [t.ascii(0x010f, 'Apple'), t.ascii(0x0110, 'iPhone 15 Pro'), t.short(0x0112, 6), t.pointer(0x8769, 1), t.pointer(0x8825, 2)],
    [t.ascii(0x9003, '2026:03:14 15:09:26'), t.rational(0x920a, 6765, 1000), t.ascii(0x9291, '5'), t.short(0xa405, 24)],
    [t.ascii(0x0001, 'N'), t.rational(0x0002, 0x12345678, 1, 0x23456789, 1, 0x3456789a, 100)],
  ]);
}
const CAMERA = { make: 'Apple', model: 'iPhone 15 Pro', dateTimeOriginal: '2026:03:14 15:09:26', subSecTimeOriginal: '5', focalLength: { numerator: 6765, denominator: 1000 }, focalLength35mm: 24 };
const exifItem = tiffBytes => new Uint8Array([...be32(6), ...latin1('Exif\0\0'), ...tiffBytes]);
const sofSos = (width, height) => [0xff, 0xc0, ...be16(11), 8, ...be16(height), ...be16(width), 1, 1, 0x11, 0, 0xff, 0xda, ...be16(2)];
const APP0 = [0xff, 0xe0, ...be16(16), ...latin1('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0];

test('heifExifRanges finds the Exif item via iinf/iloc: iloc versions 0–2, infe 2–3, base offsets, idat, several extents', () => {
  const tiffBytes = cameraTiff(false), item = exifItem(tiffBytes);
  for (const options of [
    {}, { version: 1 }, { version: 2, infeVersion: 3 }, { version: 1, base: 5, indexSize: 4 }, { parts: 3 },
    { version: 1, inIdat: true, parts: 2 }, { version: 2, inIdat: true, base: 2 },
  ]) {
    const file = heifWithExif(item, options), label = JSON.stringify(options);
    const ranges = m.heifExifRanges(file);
    assert.equal(ranges?.length, options.parts ?? 1, label);
    assert.deepEqual(m.joinRanges(file, ranges), item, label);
    assert.deepEqual(m.tiffFromExifItem(m.joinRanges(file, ranges)), tiffBytes, label);
  }
  // The worker reads only the header; ranges are checked against the whole file's size.
  const file = heifWithExif(item);
  assert.deepEqual(m.heifExifRanges(file.subarray(0, file.length - item.length - 3), file.length), m.heifExifRanges(file));
  assert.equal(m.joinRanges(file.subarray(0, 40), m.heifExifRanges(file)), null, 'bytes not in hand');
});

test('heifExifRanges returns null without an Exif item or when its bytes cannot be located safely', () => {
  const item = exifItem(cameraTiff(false));
  assert.equal(m.heifExifRanges(heifWithExif(item, { exifType: 'mime' })), null, 'no Exif item');
  assert.equal(m.heifExifRanges(heifWithExif(item, { infeVersion: 1 })), null, 'infe without item types');
  assert.equal(m.heifExifRanges(heifWithExif(item, { version: 3 })), null, 'unknown iloc version');
  assert.equal(m.heifExifRanges(heifWithExif(item, { version: 1, patch: { method: 2 } })), null, 'item-based construction');
  assert.equal(m.heifExifRanges(heifWithExif(item, { version: 1, patch: { method: 1 } })), null, 'idat construction without idat');
  assert.equal(m.heifExifRanges(heifWithExif(item, { patch: { dataRef: 1 } })), null, 'data in another file');
  assert.equal(m.heifExifRanges(heifWithExif(item, { patch: { extents: [] } })), null, 'no extents');
  assert.equal(m.heifExifRanges(heifWithExif(item, { patch: { extents: [[0, 0]] } })), null, 'zero-length extent');
  assert.equal(m.heifExifRanges(heifWithExif(item, { patch: { extents: [[0, m.MAX_EXIF_ITEM_BYTES + 1]] } }), 1e9), null, 'too large');
  const file = heifWithExif(item);
  assert.equal(m.heifExifRanges(file, file.length - 1), null, 'extent past the end of the file');
  assert.equal(m.heifExifRanges(file.subarray(0, 80)), null, 'meta box cut off');
  const noise = Uint8Array.from({ length: 4096 }, (_, i) => (i * 2654435761) >>> 24);
  assert.equal(m.heifExifRanges(noise), null);
  assert.equal(m.heifExifRanges(new Uint8Array(0)), null);
  assert.equal(m.tiffFromExifItem(Uint8Array.of(0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8)), null, 'not TIFF');
  assert.equal(m.tiffFromExifItem(Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x4d, 0x4d)), null, 'offset past the end');
});

test('the HEIC fixture: its Exif item has no camera fields, so the APP1 carries Orientation = 1 only', () => {
  const heic = new Uint8Array(readFileSync('tests/fixtures/rotated-90cw.heic'));
  const ranges = m.heifExifRanges(heic);
  assert.deepEqual(ranges, [{ offset: 758, length: 30 }]);
  const info = m.readCameraExif(m.tiffFromExifItem(m.joinRanges(heic, ranges)));
  assert.deepEqual(info, {});
  assert.equal(Buffer.from(m.exifApp1(info)).toString('hex'), 'ffe100224578696600004d4d002a00000008000101120003000000010001000000000000');
});

test('readCameraExif reads IFD0 and the Exif IFD in both byte orders; the APP1 written from it has no location', () => {
  for (const little of [false, true]) assert.deepEqual(m.readCameraExif(cameraTiff(little)), CAMERA, little ? 'II' : 'MM');
  const app1 = m.exifApp1(m.readCameraExif(cameraTiff(true))), bytes = Buffer.from(app1);
  assert.equal(bytes.readUInt16BE(0), 0xffe1);
  assert.equal(bytes.readUInt16BE(2), app1.length - 2, 'segment length');
  assert.ok(!bytes.includes(Buffer.from([0x88, 0x25])), 'no GPS IFD pointer');
  for (const value of [0x12345678, 0x23456789, 0x3456789a]) assert.ok(!bytes.includes(Buffer.from(be32(value))), 'no GPS value');
  // Written into a JPEG: the same fields read back, upright, with the capture time.
  const jpg = Uint8Array.of(0xff, 0xd8, ...app1, ...sofSos(64, 48));
  assert.deepEqual(m.readCameraExif(m.jpegExifTiff(jpg)), CAMERA);
  assert.deepEqual(m.jpegInfo(jpg), { width: 64, height: 48, orientation: 1 });
  assert.equal(m.jpegCaptureTime(jpg), Date.UTC(2026, 2, 14, 15, 9, 26) + 500);
});

test('readCameraExif drops invalid values and out-of-range pointers; non-TIFF is null', () => {
  const t = tiffTags(false);
  const bad = tiff(false, [
    [t.ascii(0x010f, '   '), t.ascii(0x0110, 'X\x01Y' + 'z'.repeat(100)), t.pointer(0x8769, 1)],
    [t.ascii(0x9003, '2026:02:30 10:00:00'), t.rational(0x920a, 50, 0), t.ascii(0x9291, '12'), t.ascii(0xa405, '24')],
  ]);
  assert.deepEqual(m.readCameraExif(bad), { model: 'XY' + 'z'.repeat(62) }, 'blank make, control character, long model, bad date, zero denominator, wrong type');
  assert.deepEqual(m.readCameraExif(tiff(false, [[t.ascii(0x010f, 'Canon'), t.long(0x8769, 0xfffff)]])), { make: 'Canon' }, 'Exif IFD pointer out of range');
  const badSubSec = tiff(false, [[t.pointer(0x8769, 1)], [t.ascii(0x9003, '2026:03:14 15:09:26'), t.ascii(0x9291, '5a'), t.rational(0x920a, 200_000, 1)]]);
  assert.deepEqual(m.readCameraExif(badSubSec), { dateTimeOriginal: '2026:03:14 15:09:26' }, 'sub-seconds not digits; focal length out of range');
  assert.equal(m.readCameraExif(new Uint8Array(16)), null);
});

test('exifDateTimeMs: camera wall clock read as UTC, sub-seconds, impossible times rejected', () => {
  const t = Date.UTC(2026, 2, 14, 15, 9, 26);
  assert.equal(m.exifDateTimeMs('2026:03:14 15:09:26'), t);
  assert.equal(m.exifDateTimeMs('2026:03:14 15:09:26', '5'), t + 500);
  assert.equal(m.exifDateTimeMs('2026:03:14 15:09:26', '25'), t + 250);
  assert.equal(m.exifDateTimeMs('2026:03:14 15:09:26', 'ab'), t, 'bad sub-seconds ignored');
  assert.equal(m.exifDateTimeMs('2024:02:29 00:00:00'), Date.UTC(2024, 1, 29), 'leap day');
  for (const bad of ['2026:02:29 00:00:00', '2026:02:31 00:00:00', '2026:13:01 00:00:00', '2026:03:14 24:00:00', '1899:12:31 23:59:59', '0000:00:00 00:00:00', '    :  :     :  :  ', '2026-03-14 15:09:26', '2026:03:14 15:09:26 ']) {
    assert.equal(m.exifDateTimeMs(bad), null, bad);
  }
});

test('jpegCaptureTime: DateTimeOriginal from the header in either byte order; null without one', () => {
  const withTime = Uint8Array.of(0xff, 0xd8, ...APP0, ...m.exifApp1({ dateTimeOriginal: '2025:12:31 23:59:59' }), ...sofSos(8, 8));
  assert.equal(m.jpegCaptureTime(withTime), Date.UTC(2025, 11, 31, 23, 59, 59));
  const t = tiffTags(true);
  const payload = exifItem(tiff(true, [[t.pointer(0x8769, 1)], [t.ascii(0x9003, '2025:01:02 03:04:05')]])).subarray(4);
  assert.equal(m.jpegCaptureTime(Uint8Array.of(0xff, 0xd8, 0xff, 0xe1, ...be16(payload.length + 2), ...payload, ...sofSos(8, 8))), Date.UTC(2025, 0, 2, 3, 4, 5), 'little-endian');
  assert.equal(m.jpegCaptureTime(Uint8Array.of(0xff, 0xd8, ...m.exifApp1({ make: 'Apple' }), ...sofSos(8, 8))), null, 'no DateTimeOriginal');
  assert.equal(m.jpegCaptureTime(jpeg(64, 48, { orientation: 6 })), null);
  assert.equal(m.jpegCaptureTime(new Uint8Array(readFileSync('tests/fixtures/rotated-exif6.jpg'))), null, 'fixture without a capture time');
  assert.equal(m.jpegCaptureTime(Uint8Array.of(0xff, 0xd8, ...sofSos(8, 8), ...m.exifApp1({ dateTimeOriginal: '2025:12:31 23:59:59' }))), null, 'after the scan starts');
  assert.equal(m.jpegCaptureTime(png(8, 8)), null);
});

test('exifInsertionPoint: after SOI and JFIF APP0; null when Exif is already there or the start is unreadable', () => {
  const dqt = [0xff, 0xdb, ...be16(4), 0, 0];
  const icc = [0xff, 0xe2, ...be16(6), 1, 2, 3, 4];
  const xmp = [0xff, 0xe1, ...be16(8), ...latin1('http\0\0')];
  assert.equal(m.exifInsertionPoint(Uint8Array.of(0xff, 0xd8, ...dqt)), 2);
  assert.equal(m.exifInsertionPoint(Uint8Array.of(0xff, 0xd8, ...APP0, ...dqt)), 20);
  assert.equal(m.exifInsertionPoint(Uint8Array.of(0xff, 0xd8, ...APP0, ...icc, ...dqt)), 20, 'before other APPn segments');
  assert.equal(m.exifInsertionPoint(Uint8Array.of(0xff, 0xd8, ...APP0, ...xmp, ...dqt)), 20, 'an XMP APP1 is not Exif');
  assert.equal(m.exifInsertionPoint(Uint8Array.of(0xff, 0xd8, ...APP0, ...m.exifApp1({}), ...dqt)), null, 'already has Exif');
  assert.equal(m.exifInsertionPoint(new Uint8Array(readFileSync('tests/fixtures/rotated-exif6.jpg'))), null, 'real JPEG with Exif');
  assert.equal(m.exifInsertionPoint(Uint8Array.of(0xff, 0xd8, ...APP0)), null, 'head ends inside the metadata');
  assert.equal(m.exifInsertionPoint(png(1, 1)), null);
  // Inserting the segment gives a JPEG whose readers see the fields, once.
  const encoded = Uint8Array.of(0xff, 0xd8, ...APP0, ...dqt, ...sofSos(64, 48));
  const at = m.exifInsertionPoint(encoded), app1 = m.exifApp1({ make: 'Apple', dateTimeOriginal: '2026:03:14 15:09:26' });
  const out = Uint8Array.of(...encoded.subarray(0, at), ...app1, ...encoded.subarray(at));
  assert.deepEqual(m.readCameraExif(m.jpegExifTiff(out)), { make: 'Apple', dateTimeOriginal: '2026:03:14 15:09:26' });
  assert.deepEqual(m.jpegInfo(out), { width: 64, height: 48, orientation: 1 });
  assert.equal(m.exifInsertionPoint(out), null, 'not added twice');
});

test('exifApp1 writes only valid fields, cleaned; Orientation is always 1', () => {
  const app1 = m.exifApp1({ make: 'Ca\nnon ', model: '', focalLength: { numerator: 0, denominator: 1 }, focalLength35mm: 70000, dateTimeOriginal: 'yesterday', subSecTimeOriginal: '1' });
  const jpg = Uint8Array.of(0xff, 0xd8, ...app1, ...sofSos(8, 8));
  assert.deepEqual(m.readCameraExif(m.jpegExifTiff(jpg)), { make: 'Canon' });
  assert.equal(m.jpegInfo(jpg).orientation, 1);
  assert.deepEqual(m.readCameraExif(m.jpegExifTiff(Uint8Array.of(0xff, 0xd8, ...m.exifApp1({ model: 'M'.repeat(80) }), ...sofSos(8, 8)))), { model: 'M'.repeat(64) });
});

// ── overlap-gap check (overlap.ts) ───────────────────────────────────────────────────────
function crop(gray, width, x0, y0, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) out.set(gray.subarray((y0 + y) * width + x0, (y0 + y) * width + x0 + w), y * w);
  return out;
}

test('overlap features: shifted views of one scene support each other; another scene or a blank does not', () => {
  const W = 512, H = 384, wide = scene(640, 480, 11);
  const a = m.extractFeatures(crop(wide, 640, 0, 0, W, H), W, H);
  const b = m.extractFeatures(crop(wide, 640, 96, 64, W, H), W, H);
  const other = m.extractFeatures(scene(W, H, 12), W, H);
  assert.ok(a.xs.length >= 200, `features ${a.xs.length}`);
  assert.equal(a.desc.length, a.xs.length * m.DESCRIPTOR_WORDS);
  assert.ok(a.xs.every(x => x >= 0 && x <= 1) && a.ys.every(y => y >= 0 && y <= H / W), 'normalised by the long side');
  assert.deepEqual(m.extractFeatures(crop(wide, 640, 0, 0, W, H), W, H), a, 'deterministic');
  assert.ok(m.putativeMatches(a, b).length <= m.MAX_MATCHES);
  assert.equal(m.overlapSupport(a, a), m.SUPPORT_CAP);
  assert.equal(m.overlapSupport(a, b), m.SUPPORT_CAP);
  assert.ok(m.overlapSupport(a, other) <= m.GAP_SUPPORT_MAX, `unrelated support ${m.overlapSupport(a, other)}`);
  const blank = m.extractFeatures(new Float32Array(W * H).fill(128), W, H);
  assert.equal(blank.xs.length, 0);
  assert.equal(m.overlapSupport(a, blank), 0);
  assert.equal(m.overlapSupport(blank, blank), 0);
});

test('similaritySupport counts matches agreeing with one shift/zoom/small roll, capped', () => {
  const r = rng(5), points = Array.from({ length: 12 }, () => [0.1 + r() * 0.6, 0.1 + r() * 0.5]);
  const features = list => ({ xs: Float32Array.from(list, p => p[0]), ys: Float32Array.from(list, p => p[1]), desc: new Int32Array(list.length * m.DESCRIPTOR_WORDS) });
  const pairs = n => Array.from({ length: n }, (_, i) => [i, i]);
  const moved = (f, n = points.length) => [features(points.slice(0, n)), features(points.slice(0, n).map(f))];
  const similarity = (s, angle, dx, dy) => ([x, y]) => [s * (Math.cos(angle) * x - Math.sin(angle) * y) + dx, s * (Math.sin(angle) * x + Math.cos(angle) * y) + dy];
  assert.equal(m.similaritySupport(...moved(similarity(1, 0, 0.1, -0.05)), pairs(12)), m.SUPPORT_CAP, 'shift');
  assert.equal(m.similaritySupport(...moved(similarity(1.2, 0.1, 0.02, 0.03)), pairs(12)), m.SUPPORT_CAP, 'zoom and slight roll');
  assert.equal(m.similaritySupport(...moved(similarity(1, 0, 0.1, 0), 5), pairs(5)), 3, 'two matches define it; three more agree');
  assert.equal(m.similaritySupport(...moved(similarity(1, 0.5, 0, 0)), pairs(12)), 0, 'roll too large');
  assert.equal(m.similaritySupport(...moved(similarity(2, 0, 0, 0)), pairs(12)), 0, 'zoom too large');
  const a = features(points), unrelated = features(Array.from({ length: 12 }, () => [r(), r() * 0.75]));
  assert.ok(m.similaritySupport(a, unrelated, pairs(12)) <= 1);
  assert.equal(m.similaritySupport(a, a, []), 0);
  assert.equal(m.similaritySupport(a, a, pairs(2)), 0);
});

test('isGap: very weak support, or weak support after a long pause', () => {
  assert.equal(m.isGap(0, 1), true);
  assert.equal(m.isGap(m.GAP_SUPPORT_MAX, 1), true);
  assert.equal(m.isGap(m.GAP_SUPPORT_MAX + 1, 1), false);
  assert.equal(m.isGap(m.GAP_WEAK_SUPPORT_MAX, m.GAP_TIME_RATIO), true);
  assert.equal(m.isGap(m.GAP_WEAK_SUPPORT_MAX, m.GAP_TIME_RATIO - 0.01), false);
  assert.equal(m.isGap(m.SUPPORT_CAP, 1000), false);
});

test('planGapCheck orders by capture time: EXIF only when every photo has it, ties keep the selection order', () => {
  const s = 1000;
  assert.deepEqual(m.planGapCheck([]), { status: 'too-few' });
  assert.deepEqual(m.planGapCheck([{ takenAt: s, lastModified: s }]), { status: 'too-few' });
  // EXIF for every photo: it decides and file times are ignored. Intervals 10, 10, 50 s; typical 10 s.
  assert.deepEqual(m.planGapCheck([{ takenAt: 30 * s, lastModified: 4 }, { takenAt: 10 * s, lastModified: 3 }, { takenAt: 20 * s, lastModified: 2 }, { takenAt: 80 * s, lastModified: 1 }]),
    { status: 'ready', order: [1, 2, 0, 3], timeRatios: [1, 1, 5] });
  // One photo without EXIF: file times for all, never mixed. The typical interval is at least 2 s.
  assert.deepEqual(m.planGapCheck([{ takenAt: 1, lastModified: 3 * s }, { takenAt: null, lastModified: s }, { takenAt: 2, lastModified: 2 * s }]),
    { status: 'ready', order: [1, 2, 0], timeRatios: [0.5, 0.5] });
  assert.deepEqual(m.planGapCheck([{ takenAt: NaN, lastModified: 2 * s }, { takenAt: 5, lastModified: s }]), { status: 'ready', order: [1, 0], timeRatios: [0.5] }, 'NaN is not a time');
  assert.deepEqual(m.planGapCheck([{ takenAt: null, lastModified: 5 * s }, { takenAt: null, lastModified: 5 * s }, { takenAt: null, lastModified: 0 }]),
    { status: 'ready', order: [2, 0, 1], timeRatios: [2, 0] }, 'equal times keep the selection order');
});

test('planGapCheck skips when times give no shooting order (identical, or stamped by a copy)', () => {
  const at = times => times.map(t => ({ takenAt: null, lastModified: t }));
  assert.deepEqual(m.planGapCheck(at([7, 7, 7, 7])), { status: 'skipped' });
  assert.deepEqual(m.planGapCheck(at([0, 3, 7, 9, 12, 20])), { status: 'skipped' }, 'copied: milliseconds apart');
  assert.equal(m.planGapCheck(at([0, m.MIN_MEDIAN_INTERVAL_MS])).status, 'ready');
  assert.deepEqual(m.planGapCheck([{ takenAt: 9, lastModified: 0 }, { takenAt: 9, lastModified: 60_000 }]), { status: 'skipped' }, 'equal EXIF times are not overridden by file times');
});

test('gapPairs maps weak neighbours back to input indices, earlier photo first', () => {
  const plan = { status: 'ready', order: [2, 0, 1, 3], timeRatios: [1, 8, 1] };
  assert.deepEqual(m.gapPairs(plan, [m.SUPPORT_CAP, 5, 1]), [[0, 1], [1, 3]]);
  assert.deepEqual(m.gapPairs(plan, [m.SUPPORT_CAP, m.SUPPORT_CAP, m.SUPPORT_CAP]), []);
});

test('gap check end to end: a walk past a scene with one jump is flagged at the jump only', () => {
  const W = 320, H = 240, wide = scene(1600, H, 21), xs = [0, 60, 120, 180, 1100, 1160, 1220];
  const features = xs.map(x => m.extractFeatures(crop(wide, 1600, x, 0, W, H), W, H));
  // Selected out of order; one photo every 2 s by file time.
  const selection = [3, 0, 6, 1, 5, 2, 4];
  const plan = m.planGapCheck(selection.map(k => ({ takenAt: null, lastModified: 1_700_000_000_000 + k * 2000 })));
  assert.deepEqual(plan.order.map(i => selection[i]), [0, 1, 2, 3, 4, 5, 6]);
  const supports = plan.order.slice(1).map((later, k) => m.overlapSupport(features[selection[plan.order[k]]], features[selection[later]]));
  assert.deepEqual(m.gapPairs(plan, supports).map(pair => pair.map(i => selection[i])), [[3, 4]], `supports ${supports}`);
});
