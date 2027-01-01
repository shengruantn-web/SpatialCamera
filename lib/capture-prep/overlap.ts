/**
 * Overlap check (PRD R1.6), warn-only: are consecutive photos of a capture likely to share enough
 * of the scene for camera alignment to link them? Pure functions: the analysis worker extracts
 * each photo's features, the page orders the photos by capture time and scores each neighbouring
 * pair, and calibration (docs/specs/capture-pipeline.md §8.2) runs the same code in node.
 *
 * Features are Shi-Tomasi corners with 256-bit BRIEF descriptors on the ≤512 px grey image the
 * blur check already makes, at two scales. A pair's support is how many mutual best descriptor
 * matches agree with one similarity transform (shift, zoom, small roll) beyond the two that define
 * it. Neighbouring shots of a walk-around share dozens; unrelated views share almost none.
 */
import { resizeArea } from "./metrics";

/** Features of one photo, posted by the analysis worker (about 17 KB for 420 features). */
export type PhotoFeatures = {
  /** Positions, normalised so the photo's longer side spans [0, 1]. */
  xs: Float32Array;
  ys: Float32Array;
  /** 256-bit BRIEF descriptors, DESCRIPTOR_WORDS 32-bit words per feature. */
  desc: Int32Array;
};

/** Detector scales relative to the analysis image, with the most features kept at each. */
const LEVELS = [
  { scale: 1, maxFeatures: 300, perCell: 8 },
  { scale: 0.7, maxFeatures: 120, perCell: 4 },
] as const;
/** Features are spread over a grid (at most `perCell` per cell) so one textured area cannot take them all. */
const GRID_X = 8, GRID_Y = 6;
/** Corners weaker than this fraction of the image's strongest are ignored. */
const MIN_RESPONSE_FRACTION = 0.01;
/** BRIEF sampling radius (px): the descriptor sees a 25 × 25 patch. */
const PATCH_RADIUS = 12;
const DESCRIPTOR_BITS = 256;
export const DESCRIPTOR_WORDS = DESCRIPTOR_BITS / 32;

/** Matching: mutual best match whose distance is at most MATCH_RATIO × the second best and MATCH_MAX_DISTANCE bits. */
const MATCH_RATIO = 0.9;
const MATCH_MAX_DISTANCE = 80;
/** Only the closest matches go to verification, which is quadratic in their number. */
export const MAX_MATCHES = 80;
/** Similarity hypotheses: the two defining matches at least 5% of the long side apart, zoom 0.6–1.67, roll ≤ 0.2 rad. */
const MIN_SPAN_SQUARED = 0.05 ** 2;
const MIN_SCALE = 0.6, MAX_SCALE = 1 / 0.6;
const MAX_ROTATION = 0.2;
/** A match agrees with a hypothesis when it lands within this distance (fraction of the long side, ≈ 6 px at 512). */
const INLIER_TOLERANCE = 0.012;

/** Support at or below this is a gap on the pictures alone. */
export const GAP_SUPPORT_MAX = 2;
/** Support at or below this is a gap when the pause before the photo is also long (GAP_TIME_RATIO). */
export const GAP_WEAK_SUPPORT_MAX = 6;
/** A pause this many times the capture's typical interval counts as long. */
export const GAP_TIME_RATIO = 5;
/** Verification stops once support reaches this: no decision depends on larger values. */
export const SUPPORT_CAP = GAP_WEAK_SUPPORT_MAX + 1;
/** The typical interval is taken as at least this (ms), so fast bursts do not make normal pauses look long. */
const MIN_TYPICAL_INTERVAL_MS = 2000;
/** Below this median interval (ms) capture times do not reflect shooting order (copied files, identical stamps). */
export const MIN_MEDIAN_INTERVAL_MS = 500;

// ---------------------------------------------------------------------------------------------
// Features

function gaussianKernel(sigma: number): Float32Array {
  const radius = Math.ceil(sigma * 2.5), kernel = new Float32Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) sum += kernel[i + radius] = Math.exp(-(i * i) / (2 * sigma * sigma));
  return kernel.map(v => v / sum);
}
const KERNEL_1 = gaussianKernel(1), KERNEL_1_5 = gaussianKernel(1.5), KERNEL_2 = gaussianKernel(2);

/** Separable blur with clamped edges. Most of feature extraction's time, hence the unclamped interior loop. */
function blur(image: ArrayLike<number>, width: number, height: number, kernel: Float32Array): Float32Array {
  const radius = (kernel.length - 1) / 2, tmp = new Float32Array(width * height), out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      if (x >= radius && x < width - radius) {
        for (let i = 0, p = row + x - radius; i < kernel.length; i++, p++) sum += image[p] * kernel[i];
      } else {
        for (let i = -radius; i <= radius; i++) sum += image[row + Math.min(width - 1, Math.max(0, x + i))] * kernel[i + radius];
      }
      tmp[row + x] = sum;
    }
  }
  // Vertical pass a row at a time; each pixel still sums its taps in the same order.
  const sums = new Float64Array(width);
  for (let y = 0; y < height; y++) {
    sums.fill(0);
    for (let i = -radius; i <= radius; i++) {
      const from = Math.min(height - 1, Math.max(0, y + i)) * width, weight = kernel[i + radius];
      for (let x = 0; x < width; x++) sums[x] += tmp[from + x] * weight;
    }
    out.set(sums, y * width);
  }
  return out;
}

/** BRIEF test pairs (x1, y1, x2, y2), Gaussian around the centre (σ = R / 2.5), fixed by a seeded PRNG. */
let pattern: Int8Array | null = null;
function briefPattern(): Int8Array {
  if (pattern) return pattern;
  let seed = 12345;
  const random = () => { // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const sigma = PATCH_RADIUS / 2.5;
  const offset = () => { // polar Box–Muller, rejecting offsets outside the patch
    for (;;) {
      const u = random() * 2 - 1, v = random() * 2 - 1, s = u * u + v * v;
      if (s <= 0 || s >= 1) continue;
      const z = Math.round(u * Math.sqrt(-2 * Math.log(s) / s) * sigma);
      if (Math.abs(z) <= PATCH_RADIUS) return z;
    }
  };
  pattern = new Int8Array(DESCRIPTOR_BITS * 4);
  for (let i = 0; i < pattern.length; i++) pattern[i] = offset();
  return pattern;
}

/** Corners of one level (positions in that level's pixels) and their descriptors. */
function levelFeatures(image: ArrayLike<number>, width: number, height: number, maxFeatures: number, perCell: number) {
  const smooth = blur(image, width, height, KERNEL_1);
  const n = width * height, gxx = new Float32Array(n), gyy = new Float32Array(n), gxy = new Float32Array(n);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx = (smooth[i - width + 1] + 2 * smooth[i + 1] + smooth[i + width + 1]) - (smooth[i - width - 1] + 2 * smooth[i - 1] + smooth[i + width - 1]);
      const gy = (smooth[i + width - 1] + 2 * smooth[i + width] + smooth[i + width + 1]) - (smooth[i - width - 1] + 2 * smooth[i - width] + smooth[i - width + 1]);
      gxx[i] = gx * gx; gyy[i] = gy * gy; gxy[i] = gx * gy;
    }
  }
  const sxx = blur(gxx, width, height, KERNEL_1_5), syy = blur(gyy, width, height, KERNEL_1_5), sxy = blur(gxy, width, height, KERNEL_1_5);
  // Shi–Tomasi: the smaller eigenvalue of the structure tensor.
  const response = new Float32Array(n);
  let strongest = 0;
  for (let i = 0; i < n; i++) {
    const a = sxx[i], c = syy[i], b = sxy[i];
    const r = (a + c) / 2 - Math.sqrt(((a - c) / 2) ** 2 + b * b);
    response[i] = r;
    if (r > strongest) strongest = r;
  }
  // Local maxima in a 5 × 5 window (ties go to the first in scan order), far enough from the edge for a full patch.
  const margin = PATCH_RADIUS + 1, floor = strongest * MIN_RESPONSE_FRACTION, candidates: { x: number; y: number; r: number }[] = [];
  for (let y = margin; y < height - margin; y++) {
    for (let x = margin; x < width - margin; x++) {
      const r = response[y * width + x];
      if (r < floor || r <= 0) continue;
      let peak = true;
      for (let dy = -2; dy <= 2 && peak; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (!dx && !dy) continue;
          const u = response[(y + dy) * width + x + dx];
          if (u > r || (u === r && (dy < 0 || (dy === 0 && dx < 0)))) { peak = false; break; }
        }
      }
      if (peak) candidates.push({ x, y, r });
    }
  }
  candidates.sort((a, b) => b.r - a.r);
  const perCellCount = new Int32Array(GRID_X * GRID_Y), kept: { x: number; y: number }[] = [];
  for (const c of candidates) {
    const cell = Math.min(GRID_X - 1, Math.floor(c.x * GRID_X / width)) + GRID_X * Math.min(GRID_Y - 1, Math.floor(c.y * GRID_Y / height));
    if (perCellCount[cell] >= perCell) continue;
    perCellCount[cell]++;
    kept.push(c);
    if (kept.length >= maxFeatures) break;
  }
  const sampled = blur(image, width, height, KERNEL_2), tests = briefPattern();
  const desc = new Int32Array(kept.length * DESCRIPTOR_WORDS);
  kept.forEach((c, k) => {
    for (let bit = 0; bit < DESCRIPTOR_BITS; bit++) {
      const t = bit * 4;
      if (sampled[(c.y + tests[t + 1]) * width + c.x + tests[t]] < sampled[(c.y + tests[t + 3]) * width + c.x + tests[t + 2]]) {
        desc[k * DESCRIPTOR_WORDS + (bit >>> 5)] |= 1 << (bit & 31);
      }
    }
  });
  return { kept, desc };
}

/** Features of a grey image (the ≤512 px analysis image, row-major). */
export function extractFeatures(gray: ArrayLike<number>, width: number, height: number): PhotoFeatures {
  const long = Math.max(width, height), xs: number[] = [], ys: number[] = [], descs: Int32Array[] = [];
  for (const level of LEVELS) {
    const w = Math.round(width * level.scale), h = Math.round(height * level.scale);
    const image = level.scale === 1 ? gray : resizeArea(gray, width, height, w, h);
    const { kept, desc } = levelFeatures(image, w, h, level.maxFeatures, level.perCell);
    for (const c of kept) { xs.push(c.x / level.scale / long); ys.push(c.y / level.scale / long); }
    descs.push(desc);
  }
  const desc = new Int32Array(xs.length * DESCRIPTOR_WORDS);
  let at = 0;
  for (const d of descs) { desc.set(d, at); at += d.length; }
  return { xs: Float32Array.from(xs), ys: Float32Array.from(ys), desc };
}

// ---------------------------------------------------------------------------------------------
// Pair support

let bitCounts: Uint8Array | null = null;
/** Set bits of every 16-bit value. */
function bitCountTable(): Uint8Array {
  if (!bitCounts) {
    bitCounts = new Uint8Array(65536);
    for (let i = 1; i < 65536; i++) bitCounts[i] = (i & 1) + bitCounts[i >>> 1];
  }
  return bitCounts;
}

/**
 * Putative correspondences [index in a, index in b], closest first, at most MAX_MATCHES: mutual
 * best matches by Hamming distance that pass the ratio and distance tests.
 */
export function putativeMatches(a: PhotoFeatures, b: PhotoFeatures): [number, number][] {
  const na = a.xs.length, nb = b.xs.length, da = a.desc, db = b.desc, bits = bitCountTable();
  const bestOfB = new Int32Array(nb).fill(-1), distOfB = new Int32Array(nb).fill(DESCRIPTOR_BITS + 1);
  const bestOfA = new Int32Array(na).fill(-1), first = new Int32Array(na), second = new Int32Array(na);
  for (let i = 0; i < na; i++) {
    const o = i * 8; // DESCRIPTOR_WORDS, unrolled: this loop is most of the check's main-thread time
    const a0 = da[o], a1 = da[o + 1], a2 = da[o + 2], a3 = da[o + 3], a4 = da[o + 4], a5 = da[o + 5], a6 = da[o + 6], a7 = da[o + 7];
    let d1 = DESCRIPTOR_BITS + 1, d2 = DESCRIPTOR_BITS + 1, best = -1;
    for (let j = 0, p = 0; j < nb; j++, p += 8) {
      let x = a0 ^ db[p], d = bits[x & 0xffff] + bits[x >>> 16];
      x = a1 ^ db[p + 1]; d += bits[x & 0xffff] + bits[x >>> 16];
      x = a2 ^ db[p + 2]; d += bits[x & 0xffff] + bits[x >>> 16];
      x = a3 ^ db[p + 3]; d += bits[x & 0xffff] + bits[x >>> 16];
      x = a4 ^ db[p + 4]; d += bits[x & 0xffff] + bits[x >>> 16];
      x = a5 ^ db[p + 5]; d += bits[x & 0xffff] + bits[x >>> 16];
      x = a6 ^ db[p + 6]; d += bits[x & 0xffff] + bits[x >>> 16];
      x = a7 ^ db[p + 7]; d += bits[x & 0xffff] + bits[x >>> 16];
      if (d < d1) { d2 = d1; d1 = d; best = j; } else if (d < d2) d2 = d;
      if (d < distOfB[j]) { distOfB[j] = d; bestOfB[j] = i; }
    }
    bestOfA[i] = best; first[i] = d1; second[i] = d2;
  }
  const matches: [number, number, number][] = [];
  for (let i = 0; i < na; i++) {
    const j = bestOfA[i];
    if (j >= 0 && bestOfB[j] === i && first[i] <= MATCH_MAX_DISTANCE && first[i] <= MATCH_RATIO * second[i]) matches.push([i, j, first[i]]);
  }
  matches.sort((x, y) => x[2] - y[2]);
  return matches.slice(0, MAX_MATCHES).map(([i, j]) => [i, j]);
}

/**
 * Support for the best similarity transform between the matched positions: every pair of matches
 * defines one; the result is how many matches it maps to within INLIER_TOLERANCE, beyond its own
 * two. Exhaustive, so it is deterministic; stops at SUPPORT_CAP.
 */
export function similaritySupport(a: PhotoFeatures, b: PhotoFeatures, matches: readonly (readonly [number, number])[]): number {
  const n = matches.length;
  if (n < 3) return 0;
  const ax = new Float64Array(n), ay = new Float64Array(n), bx = new Float64Array(n), by = new Float64Array(n);
  matches.forEach(([i, j], k) => { ax[k] = a.xs[i]; ay[k] = a.ys[i]; bx[k] = b.xs[j]; by[k] = b.ys[j]; });
  const tolerance2 = INLIER_TOLERANCE ** 2, minCos = Math.cos(MAX_ROTATION);
  let best = 2;
  for (let p = 0; p < n; p++) {
    for (let q = p + 1; q < n; q++) {
      const dax = ax[q] - ax[p], day = ay[q] - ay[p], dbx = bx[q] - bx[p], dby = by[q] - by[p], span = dax * dax + day * day;
      if (span < MIN_SPAN_SQUARED) continue;
      // b = s·R(θ)·a + t, with (c, s) = s·(cos θ, sin θ)
      const c = (dax * dbx + day * dby) / span, s = (dax * dby - day * dbx) / span, scale = Math.hypot(c, s);
      if (scale < MIN_SCALE || scale > MAX_SCALE || c / scale < minCos) continue;
      const tx = bx[p] - (c * ax[p] - s * ay[p]), ty = by[p] - (s * ax[p] + c * ay[p]);
      let agree = 0;
      for (let k = 0; k < n; k++) {
        const ex = c * ax[k] - s * ay[k] + tx - bx[k], ey = s * ax[k] + c * ay[k] + ty - by[k];
        if (ex * ex + ey * ey < tolerance2) agree++;
      }
      if (agree > best) {
        best = agree;
        if (best - 2 >= SUPPORT_CAP) return SUPPORT_CAP;
      }
    }
  }
  return best - 2;
}

/** Overlap support of two photos (0 … SUPPORT_CAP); `a` is the earlier photo. */
export function overlapSupport(a: PhotoFeatures, b: PhotoFeatures): number {
  return similaritySupport(a, b, putativeMatches(a, b));
}

/**
 * Whether a neighbouring pair is a likely gap. `timeRatio` is the pause between the two photos
 * over the capture's typical interval: a long pause plus weak support usually means the
 * photographer moved on (another side of the building) without bridging shots.
 */
export function isGap(support: number, timeRatio: number): boolean {
  return support <= GAP_SUPPORT_MAX || (support <= GAP_WEAK_SUPPORT_MAX && timeRatio >= GAP_TIME_RATIO);
}

// ---------------------------------------------------------------------------------------------
// Order

export type GapPlan =
  | { status: "too-few" }
  /** Capture times do not give a shooting order. */
  | { status: "skipped" }
  /** `order`: indices into the input in capture order; `timeRatios[k]`: pause before photo order[k + 1] over the typical interval. */
  | { status: "ready"; order: number[]; timeRatios: number[] };

function median(values: readonly number[]): number {
  const sorted = [...values].sort((x, y) => x - y), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Shooting order of the photos to compare. Times are the EXIF capture time when every photo has
 * one (camera clock, unaffected by copying), otherwise the files' modification times; the two are
 * never mixed, as EXIF times carry no time zone. Equal times keep the selection order. When the
 * median interval is under MIN_MEDIAN_INTERVAL_MS the times are not a usable order (all equal, or
 * stamped by a copy) and the check is skipped.
 */
export function planGapCheck(photos: readonly { takenAt: number | null; lastModified: number }[]): GapPlan {
  if (photos.length < 2) return { status: "too-few" };
  const exif = photos.every(p => p.takenAt !== null && Number.isFinite(p.takenAt));
  const times = photos.map(p => exif ? p.takenAt! : p.lastModified);
  const order = photos.map((_, i) => i).sort((i, j) => times[i] - times[j] || i - j);
  const intervals = order.slice(1).map((photo, k) => times[photo] - times[order[k]]);
  const typical = median(intervals);
  if (!(typical >= MIN_MEDIAN_INTERVAL_MS)) return { status: "skipped" };
  const unit = Math.max(MIN_TYPICAL_INTERVAL_MS, typical);
  return { status: "ready", order, timeRatios: intervals.map(dt => dt / unit) };
}

/** The likely gaps of a ready plan as [earlier, later] input indices, given each neighbouring pair's support. */
export function gapPairs(plan: Extract<GapPlan, { status: "ready" }>, supports: readonly number[]): [number, number][] {
  return plan.timeRatios.flatMap((ratio, k): [number, number][] => isGap(supports[k], ratio) ? [[plan.order[k], plan.order[k + 1]]] : []);
}
