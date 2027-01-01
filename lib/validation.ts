import type { ImageSize } from "./capture-prep/dimensions"; // S18a
export const MIN_IMAGES = 12;
export const MAX_IMAGES = 200;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
export type ImageInput = { name: string; bytes: number; mime: string };

// S18a (spec §7.16): per-owner quotas, checked when a capture is created and when a failed one is resubmitted.
/** Captures one owner may have uploading, queued or processing at once. */
export const MAX_ACTIVE_CAPTURES = 10;
/** Bytes one owner may keep: photos and videos as declared, plus published results, previews and checkpoints. */
export const MAX_OWNER_STORAGE_BYTES = 20 * 1024 * 1024 * 1024;

export const MAX_NAME_LENGTH = 80;
/** A capture name, trimmed: used on create and on rename (S7). */
export function validateName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > MAX_NAME_LENGTH) throw new Error(`Give your capture a name of 1–${MAX_NAME_LENGTH} characters.`);
  return value.trim();
}

export function validateManifest(value: unknown): { name: string; images: ImageInput[]; researchExport: boolean } {
  if (!value || typeof value !== "object") throw new Error("Invalid capture.");
  const input = value as Record<string, unknown>;
  const name = validateName(input.name);
  if (input.research_export !== undefined && typeof input.research_export !== "boolean") throw new Error("Invalid capture.");
  if (!Array.isArray(input.images) || input.images.length < MIN_IMAGES || input.images.length > MAX_IMAGES) throw new Error(`Choose ${MIN_IMAGES}–${MAX_IMAGES} overlapping photos.`);
  let total = 0;
  const images = input.images.map((image: unknown) => {
    if (!image || typeof image !== "object") throw new Error("Invalid photo.");
    const item = image as ImageInput;
    if (typeof item.name !== "string" || !item.name.length || item.name.length > 255) throw new Error("Invalid photo filename.");
    if (!["image/jpeg", "image/png"].includes(item.mime)) throw new Error("Use JPG or PNG photos. Convert HEIC photos before uploading.");
    if (!Number.isSafeInteger(item.bytes) || item.bytes <= 0 || item.bytes > MAX_IMAGE_BYTES) throw new Error("Each photo must be smaller than 20 MB.");
    total += item.bytes;
    return { name: item.name, bytes: item.bytes, mime: item.mime };
  });
  if (total > MAX_TOTAL_BYTES) throw new Error("Keep the complete capture under 1 GB.");
  return { name, images, researchExport: input.research_export === true };
}
// ---- S10 (ADR-0009): video source ------------------------------------------------------------------
/**
 * One phone clip per capture. 1 GiB matches the photo path's total and covers about 2.5 min of 4K60 HEVC
 * or 8 min of 1080p30 H.264 (spec §7.11); the worker additionally refuses clips over 10 minutes.
 */
export const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
/**
 * Multipart part size. R2 needs at least 5 MiB for every part but the last; 8 MiB keeps one buffered
 * part well inside Worker memory and bounds a 1 GiB video to 128 parts (R2 allows 10,000).
 */
export const VIDEO_PART_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_PARTS = Math.ceil(MAX_VIDEO_BYTES / VIDEO_PART_BYTES);
export const VIDEO_TYPES: Record<string, "mp4" | "mov"> = { "video/mp4": "mp4", "video/quicktime": "mov" };
export type VideoInput = { name: string; bytes: number; mime: string };
export const videoParts = (bytes: number) => Math.ceil(bytes / VIDEO_PART_BYTES);
/** Exact size of part `n` (1-based) of a video of `bytes` bytes: every part is full except the last. */
export const videoPartBytes = (bytes: number, n: number) =>
  n < videoParts(bytes) ? VIDEO_PART_BYTES : bytes - VIDEO_PART_BYTES * (videoParts(bytes) - 1);
export function validateVideoManifest(value: unknown): { name: string; video: VideoInput; keepVideo: boolean } {
  if (!value || typeof value !== "object") throw new Error("Invalid capture.");
  const input = value as Record<string, unknown>;
  const name = validateName(input.name);
  const video = input.video as VideoInput | undefined;
  if (input.research_export !== undefined && input.research_export !== false) throw new Error("A COLMAP package requires photos.");
  if (!video || typeof video !== "object" || Array.isArray(video)) throw new Error("Choose one MP4 or MOV video.");
  if (typeof video.name !== "string" || !video.name.length || video.name.length > 255) throw new Error("Invalid video filename.");
  if (typeof video.mime !== "string" || !Object.hasOwn(VIDEO_TYPES, video.mime)) throw new Error("Use an MP4 or MOV video.");
  if (!Number.isSafeInteger(video.bytes) || video.bytes < 16 || video.bytes > MAX_VIDEO_BYTES) throw new Error("Keep the video under 1 GB.");
  if (input.keep_video !== undefined && typeof input.keep_video !== "boolean") throw new Error("Invalid capture.");
  return { name, video: { name: video.name, bytes: video.bytes, mime: video.mime }, keepVideo: input.keep_video === true };
}
/** ISO base media (MP4) and QuickTime files are a sequence of atoms; the first is one of these. */
const VIDEO_ATOMS = new Set(["ftyp", "wide", "free", "skip", "mdat", "moov", "pnot"]);
export function isVideo(bytes: Uint8Array) {
  return bytes.length >= 8 && VIDEO_ATOMS.has(String.fromCharCode(...bytes.subarray(4, 8)));
}
// ---- end S10 ----------------------------------------------------------------------------------------
// ---- S18a: photo and PLY content checks (spec §7.2, §7.3) --------------------------------------------
/**
 * Pixel size of a whole JPEG or PNG upload, or null when the bytes are not one. Nothing is decoded: the
 * structure up to the first image data is walked, and that data must exist. JPEG: SOI, then length-checked
 * segments with exactly one frame header (SOF, as libjpeg requires) before the first scan (SOS), which
 * must be followed by entropy-coded data. EOI is not required (motion photos append data after it).
 * PNG: the signature, a 13-byte IHDR first, then whole chunks up to the first non-empty IDAT.
 */
export function photoSize(bytes: Uint8Array, mime: string): ImageSize | null {
  return mime === "image/jpeg" ? jpegFrame(bytes) : mime === "image/png" ? pngFrame(bytes) : null;
}
function jpegFrame(b: Uint8Array): ImageSize | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  let size: ImageSize | null = null;
  while (i < b.length) {
    if (b[i] !== 0xff) return null;
    while (i < b.length && b[i] === 0xff) i++; // fill bytes
    const marker = b[i++];
    // A second SOI, EOI, restart, TEM or stuffed 0x00 cannot appear before the first scan.
    if (marker === undefined || marker === 0x00 || marker === 0x01 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) return null;
    if (i + 2 > b.length) return null;
    const length = (b[i] << 8) | b[i + 1];
    if (length < 2 || i + length > b.length) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const components = b[i + 7];
      if (size || length < 8 || !components || length < 8 + 3 * components) return null;
      size = { height: (b[i + 3] << 8) | b[i + 4], width: (b[i + 5] << 8) | b[i + 6] };
      if (!size.width || !size.height) return null;
    }
    // The scan's first byte must be entropy-coded data: 0xFF starts a marker unless a stuffed 0x00 follows.
    if (marker === 0xda) return size && i + length < b.length && (b[i + length] !== 0xff || b[i + length + 1] === 0x00) ? size : null;
    i += length;
  }
  return null;
}
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function pngFrame(b: Uint8Array): ImageSize | null {
  if (b.length < 8 + 25 || PNG_SIGNATURE.some((v, i) => b[i] !== v)) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const type = (at: number) => String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
  if (view.getUint32(8) !== 13 || type(12) !== "IHDR") return null;
  const width = view.getUint32(16), height = view.getUint32(20);
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff) return null;
  for (let at = 8; at + 12 <= b.length;) {
    const length = view.getUint32(at);
    if (length > 0x7fffffff || at + 12 + length > b.length) return null;
    // The PNG spec allows zero-length IDAT chunks; the image data starts at the first non-empty one.
    if (type(at + 4) === "IDAT" && length) return { width, height };
    if (type(at + 4) === "IEND") return null;
    at += 12 + length;
  }
  return null;
}
/** PLY scalar property types and their sizes in bytes; list properties are refused. */
const PLY_TYPES: Record<string, number> = {
  char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2,
  int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8,
};
const GAUSSIAN_PROPERTIES = ["x", "y", "z", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3", "f_dc_0", "f_dc_1", "f_dc_2"];
/** The PLY header must end within this many bytes (a degree-3 Gaussian header is about 2 KB). */
export const MAX_PLY_HEADER_BYTES = 16 * 1024;
export type PlyLayout = { headerBytes: number; vertices: number; stride: number };
/**
 * Layout of a binary little-endian Gaussian-splat PLY from its first bytes, or null. The rules are those
 * of the GPU worker's validate_ply, a little stricter: printable ASCII header lines, `format
 * binary_little_endian 1.0` once, one `element vertex N` with 1 ≤ N ≤ MAX_SPLAT_POINTS and every other
 * element empty, scalar properties only with unique vertex names, and the 14 Gaussian properties as
 * 4-byte floats. The caller requires the file to be exactly headerBytes + vertices × stride long.
 */
export function parsePlyHeader(prefix: Uint8Array): PlyLayout | null {
  let start = 0, format = false, element: string | null = null, vertices = 0, stride = 0;
  const vertexTypes = new Map<string, string>();
  for (let line = 0; ; line++) {
    const end = prefix.indexOf(0x0a, start);
    if (end < 0 || end >= MAX_PLY_HEADER_BYTES) return null;
    const bytes = prefix.subarray(start, end);
    if (bytes.some(c => c !== 0x09 && c !== 0x0d && (c < 0x20 || c > 0x7e))) return null;
    const fields = String.fromCharCode(...bytes).split(/[ \t\r]+/).filter(Boolean);
    start = end + 1;
    if (line === 0) { if (fields.length !== 1 || fields[0] !== "ply") return null; continue; }
    if (!fields.length) return null;
    const [directive] = fields;
    if (directive === "comment" || directive === "obj_info") continue;
    if (fields.length === 1 && directive === "end_header") break;
    if (directive === "format") {
      if (format || fields.length !== 3 || fields[1] !== "binary_little_endian" || fields[2] !== "1.0") return null;
      format = true;
    } else if (directive === "element" && fields.length === 3) {
      if (!/^(0|[1-9]\d{0,9})$/.test(fields[2])) return null;
      const count = Number(fields[2]);
      element = fields[1];
      if (element === "vertex") {
        if (vertices || count < 1 || count > MAX_SPLAT_POINTS) return null;
        vertices = count;
      } else if (count !== 0) return null;
    } else if (directive === "property") {
      if (element === null || fields.length !== 3 || !Object.hasOwn(PLY_TYPES, fields[1])) return null;
      if (element === "vertex") {
        if (vertexTypes.has(fields[2])) return null;
        vertexTypes.set(fields[2], fields[1]);
        stride += PLY_TYPES[fields[1]];
      }
    } else return null;
  }
  if (!format || !vertices) return null;
  if (!GAUSSIAN_PROPERTIES.every(name => ["float", "float32"].includes(vertexTypes.get(name) ?? ""))) return null;
  return { headerBytes: start, vertices, stride };
}
// ---- end S18a ---------------------------------------------------------------------------------------
export const MAX_PLY_BYTES = 90 * 1024 * 1024;
export const MAX_SPZ_BYTES = 48 * 1024 * 1024;
export const MAX_SPLAT_POINTS = 10_000_000;
/**
 * S12 (ADR-0007): the coarse LOD a worker sends beside the full SPZ. 50,000 splats at SH degree 0 inflate
 * to about 1 MB, so 8 MB of gzip is generous; both caps keep it quick to fetch and cheap to vet.
 */
export const MAX_LOD_POINTS = 50_000;
export const MAX_LOD_BYTES = 8 * 1024 * 1024;
const SPZ_MAGIC = 0x5053474e; // "NGSP"
const SPZ_SH_DIMS = [0, 3, 8, 15];
/** Decompressed size of a legacy SPZ: the header, then per point position (3×24 bit), alpha, color,
 * scale, rotation (v2: 3 bytes, v3: 4) and the SH coefficients of its degree, one byte each. */
export const spzRawBytes = (version: number, points: number, shDegree: number) =>
  16 + points * (9 + 1 + 3 + 3 + (version >= 3 ? 4 : 3) + SPZ_SH_DIMS[shDegree] * 3);
export const isGzip = (bytes: Uint8Array) => bytes.length >= 18 && bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 0x08;
/**
 * Checks the 16-byte header of a decompressed SPZ (the gzip "legacy" container, versions 2–3, that the
 * worker writes and Spark reads) against the compressed size the uploader declared. Returns the point
 * count and `rawBytes`, the exact decompressed size the header implies (the API inflates the whole upload
 * and requires exactly that many bytes), or null when the header is not one we serve.
 */
export function parseSpzHeader(header: Uint8Array, compressedBytes: number) {
  if (header.length < 16) return null;
  const view = new DataView(header.buffer, header.byteOffset, 16);
  const [magic, version, points] = [view.getUint32(0, true), view.getUint32(4, true), view.getUint32(8, true)];
  const [shDegree, fractionalBits, flags, reserved] = [header[12], header[13], header[14], header[15]];
  // Flag 0x1 is antialiasing (harmless); 0x2 announces extensions this server does not vet.
  if (magic !== SPZ_MAGIC || (version !== 2 && version !== 3) || points < 1 || points > MAX_SPLAT_POINTS ||
    shDegree > 3 || fractionalBits > 23 || reserved !== 0 || flags & ~0x1) return null;
  // Decompressed size is fixed by the header; gzip can neither expand it ~1000× nor shrink it to nothing.
  const raw = spzRawBytes(version, points, shDegree);
  if (raw > compressedBytes * 1032 || compressedBytes > raw * 1.01 + 1024) return null;
  return { version, points, shDegree, rawBytes: raw };
}
/** Optional `metrics` in a worker status PATCH. Unknown keys are ignored; known keys are range-checked. */
export function parseWorkerMetrics(value: unknown, video = false) {
  if (value === undefined || value === null) return { alignmentRatio: null, extractedFrameCount: null };
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid worker metrics.");
  const ratio = (value as Record<string, unknown>).alignment_ratio;
  const count = (value as Record<string, unknown>).extracted_frame_count;
  if (ratio != null && (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio < 0 || ratio > 1)) throw new Error("Invalid worker metrics: alignment_ratio must be a number from 0 to 1.");
  if (count != null && (!video || typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 200)) {
    throw new Error("Expected 1–200 selected frames for a video.");
  }
  return { alignmentRatio: ratio ?? null, extractedFrameCount: count ?? null };
}
