/**
 * EXIF for capture preparation. Pure byte parsing and writing: runs in workers and node tests.
 *
 *  - HEIC → JPEG (PRD R1.3): the HEIF `Exif` item is found through the `meta` box (`iinf` names
 *    it, `iloc` says where its bytes are). Its payload is a 4-byte offset followed by a TIFF
 *    structure, the same structure a JPEG APP1 "Exif" segment carries. `exifApp1` writes a minimal
 *    APP1 with the fields camera alignment uses (make, model, focal length) and the capture time.
 *  - Overlap check (R1.6): `jpegCaptureTime` reads DateTimeOriginal from a JPEG header, so photos
 *    can be put in shooting order.
 *
 * Location is never read or written: the GPS IFD (tag 0x8825) is not followed and no GPS tag is
 * produced, so a converted photo carries no position. Orientation is always written as 1 because
 * the converted pixels are already upright.
 */

/** The camera fields kept from a HEIC photo. Every field is optional; invalid values are dropped. */
export type CameraExif = {
  make?: string;
  model?: string;
  /** FocalLength (mm) as the RATIONAL the camera wrote. */
  focalLength?: { numerator: number; denominator: number };
  /** FocalLengthIn35mmFilm (mm). */
  focalLength35mm?: number;
  /** DateTimeOriginal, "YYYY:MM:DD HH:MM:SS" (camera local time). */
  dateTimeOriginal?: string;
  /** SubSecTimeOriginal: the fraction of a second, as digits. */
  subSecTimeOriginal?: string;
};

/** A byte range of the file. */
export type ByteRange = { offset: number; length: number };

/** Largest HEIF Exif item read (camera items are a few KB; MakerNotes can reach tens of KB). */
export const MAX_EXIF_ITEM_BYTES = 1024 * 1024;
/** Longest Make / Model string kept. */
const MAX_TEXT = 64;

const TAG = {
  make: 0x010f, model: 0x0110, orientation: 0x0112, exifIfd: 0x8769,
  exifVersion: 0x9000, dateTimeOriginal: 0x9003, focalLength: 0x920a, subSecTimeOriginal: 0x9291, focalLength35mm: 0xa405,
} as const;
const TYPE = { byte: 1, ascii: 2, short: 3, long: 4, rational: 5, undefined: 7 } as const;
export const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

const u16 = (b: Uint8Array, i: number, little = false) => little ? b[i] | (b[i + 1] << 8) : (b[i] << 8) | b[i + 1];
const u32 = (b: Uint8Array, i: number, little = false) =>
  (little ? (b[i + 3] << 24) | (b[i + 2] << 16) | (b[i + 1] << 8) | b[i] : (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u64 = (b: Uint8Array, i: number) => u32(b, i) * 2 ** 32 + u32(b, i + 4);
const fourcc = (b: Uint8Array, i: number) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

// ---------------------------------------------------------------------------------------------
// HEIF: locate the Exif item

type Box = { type: string; body: number; end: number };

/** The boxes in b[start, end). Stops at the first box that is malformed or runs past `end`. */
function readBoxes(b: Uint8Array, start: number, end: number): Box[] {
  const out: Box[] = [];
  for (let i = start; i + 8 <= end;) {
    let size = u32(b, i), body = i + 8;
    if (size === 1) {
      if (i + 16 > end) break;
      size = u64(b, i + 8);
      body = i + 16;
    } else if (size === 0) size = end - i; // extends to the end of its container
    if (size < body - i || i + size > end) break;
    out.push({ type: fourcc(b, i + 4), body, end: i + size });
    i += size;
  }
  return out;
}

/** Item ID of the first `infe` entry of type "Exif" in an `iinf` box, or null. */
function exifItemId(b: Uint8Array, iinf: Box): number | null {
  if (iinf.body + 4 > iinf.end) return null;
  const entries = iinf.body + 4 + (b[iinf.body] === 0 ? 2 : 4); // version 0: 16-bit entry count
  for (const infe of readBoxes(b, entries, iinf.end)) {
    if (infe.type !== "infe") continue;
    const version = b[infe.body];
    if (version < 2) continue; // versions 0/1 have no item_type
    const idBytes = version === 2 ? 2 : 4;
    const at = infe.body + 4;
    if (at + idBytes + 6 > infe.end) continue;
    if (fourcc(b, at + idBytes + 2) === "Exif") return version === 2 ? u16(b, at) : u32(b, at);
  }
  return null;
}

/** Reads a 0-, 4- or 8-byte unsigned field; null for any other size. */
function sized(b: Uint8Array, at: number, size: number): number | null {
  return size === 0 ? 0 : size === 4 ? u32(b, at) : size === 8 ? u64(b, at) : null;
}

/**
 * Where the bytes of a HEIF file's Exif item are, from the start of the file (`header`, which must
 * hold the whole `meta` box). Null when there is no Exif item or it cannot be located safely:
 * external data, item-based construction, "rest of file" extents, ranges outside `fileSize`, or
 * more than MAX_EXIF_ITEM_BYTES in total.
 */
export function heifExifRanges(header: Uint8Array, fileSize = header.length): ByteRange[] | null {
  const meta = readBoxes(header, 0, header.length).find(box => box.type === "meta");
  if (!meta) return null;
  const children = readBoxes(header, meta.body + 4, meta.end); // `meta` is a full box: skip version/flags
  const iinf = children.find(box => box.type === "iinf");
  const iloc = children.find(box => box.type === "iloc");
  if (!iinf || !iloc) return null;
  const id = exifItemId(header, iinf);
  if (id === null) return null;

  const b = header, end = iloc.end, version = b[iloc.body];
  if (version > 2) return null;
  let p = iloc.body + 4;
  const fits = (n: number) => p + n <= end;
  if (!fits(2)) return null;
  const offsetSize = b[p] >> 4, lengthSize = b[p] & 15, baseSize = b[p + 1] >> 4, indexSize = version > 0 ? b[p + 1] & 15 : 0;
  p += 2;
  const idSize = version < 2 ? 2 : 4;
  if (!fits(idSize)) return null;
  const count = version < 2 ? u16(b, p) : u32(b, p);
  p += idSize;
  for (let item = 0; item < count; item++) {
    if (!fits(idSize + (version > 0 ? 2 : 0) + 2 + baseSize + 2)) return null;
    const itemId = version < 2 ? u16(b, p) : u32(b, p);
    p += idSize;
    let method = 0;
    if (version > 0) { method = u16(b, p) & 15; p += 2; }
    const dataReference = u16(b, p);
    p += 2;
    const base = sized(b, p, baseSize);
    p += baseSize;
    const extents = u16(b, p);
    p += 2;
    const ranges: ByteRange[] = [];
    for (let e = 0; e < extents; e++) {
      if (!fits(indexSize + offsetSize + lengthSize)) return null;
      p += indexSize;
      const offset = sized(b, p, offsetSize);
      p += offsetSize;
      const length = sized(b, p, lengthSize);
      p += lengthSize;
      if (offset === null || length === null) return null;
      ranges.push({ offset, length });
    }
    if (itemId !== id) continue;
    if (base === null || dataReference !== 0 || ranges.length === 0) return null;
    let origin = 0, limit = fileSize;
    if (method === 1) { // offsets into the `idat` box of this `meta`
      const idat = children.find(box => box.type === "idat");
      if (!idat) return null;
      origin = idat.body;
      limit = idat.end;
    } else if (method !== 0) return null;
    let total = 0;
    const located = ranges.map(r => ({ offset: origin + base + r.offset, length: r.length }));
    for (const r of located) {
      total += r.length;
      if (r.length === 0 || r.offset + r.length > limit || total > MAX_EXIF_ITEM_BYTES) return null;
    }
    return located;
  }
  return null;
}

/** Concatenates byte ranges of `bytes` (ranges from heifExifRanges over the same bytes). */
export function joinRanges(bytes: Uint8Array, ranges: readonly ByteRange[]): Uint8Array | null {
  const total = ranges.reduce((n, r) => n + r.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const r of ranges) {
    if (r.offset + r.length > bytes.length) return null;
    out.set(bytes.subarray(r.offset, r.offset + r.length), at);
    at += r.length;
  }
  return out;
}

export const isTiff = (b: Uint8Array, i: number) => i + 8 <= b.length
  && ((b[i] === 0x49 && b[i + 1] === 0x49 && b[i + 2] === 0x2a && b[i + 3] === 0) // "II*\0" little-endian
    || (b[i] === 0x4d && b[i + 1] === 0x4d && b[i + 2] === 0 && b[i + 3] === 0x2a)); // "MM\0*" big-endian

/** The TIFF structure inside a HEIF Exif item: a 4-byte big-endian offset, then (after that many bytes) the TIFF. */
export function tiffFromExifItem(item: Uint8Array): Uint8Array | null {
  if (item.length < 4) return null;
  const start = 4 + u32(item, 0);
  return isTiff(item, start) ? item.subarray(start) : null;
}

// ---------------------------------------------------------------------------------------------
// TIFF: read the camera fields

type Entry = { type: number; count: number; at: number };

/** The entries of the IFD at `offset`, by tag; empty when out of bounds. */
function readIfd(t: Uint8Array, offset: number, little: boolean): Map<number, Entry> {
  const entries = new Map<number, Entry>();
  if (offset < 8 || offset + 2 > t.length) return entries;
  const count = u16(t, offset, little);
  for (let k = 0; k < count; k++) {
    const e = offset + 2 + k * 12;
    if (e + 12 > t.length) break;
    const type = u16(t, e + 2, little), size = TYPE_SIZE[type];
    if (!size) continue;
    const count = u32(t, e + 4, little), bytes = count * size;
    const at = bytes <= 4 ? e + 8 : u32(t, e + 8, little);
    if (count === 0 || at + bytes > t.length) continue;
    entries.set(u16(t, e, little), { type, count, at });
  }
  return entries;
}

/** Printable ASCII of an ASCII entry (up to its NUL), trimmed and capped; undefined when empty. */
function text(t: Uint8Array, entry: Entry | undefined, max = MAX_TEXT): string | undefined {
  if (!entry || entry.type !== TYPE.ascii) return undefined;
  let s = "";
  for (let i = 0; i < Math.min(entry.count, 256); i++) {
    const c = t[entry.at + i];
    if (c === 0) break;
    if (c >= 0x20 && c <= 0x7e) s += String.fromCharCode(c);
  }
  s = s.trim().slice(0, max).trim();
  return s || undefined;
}

/** SHORT or LONG value of an entry; undefined otherwise. */
function integer(t: Uint8Array, entry: Entry | undefined, little: boolean): number | undefined {
  if (!entry) return undefined;
  if (entry.type === TYPE.short) return u16(t, entry.at, little);
  if (entry.type === TYPE.long) return u32(t, entry.at, little);
  return undefined;
}

const DATE_TIME = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

/** Milliseconds of an EXIF "YYYY:MM:DD HH:MM:SS" wall-clock time (read as UTC), or null if not a real time. */
export function exifDateTimeMs(value: string, subSec?: string): number | null {
  const m = DATE_TIME.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  if (year < 1900 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  if (new Date(ms).getUTCDate() !== day) return null; // 31 February and the like
  const fraction = subSec && /^\d{1,9}$/.test(subSec) ? Number(`0.${subSec}`) * 1000 : 0;
  return ms + fraction;
}

/** The camera fields of an EXIF TIFF structure (IFD0 and the Exif IFD; never the GPS IFD). Null if not TIFF. */
export function readCameraExif(tiff: Uint8Array): CameraExif | null {
  if (!isTiff(tiff, 0)) return null;
  const little = tiff[0] === 0x49;
  const ifd0 = readIfd(tiff, u32(tiff, 4, little), little);
  const info: CameraExif = {};
  const make = text(tiff, ifd0.get(TAG.make)), model = text(tiff, ifd0.get(TAG.model));
  if (make) info.make = make;
  if (model) info.model = model;
  const pointer = integer(tiff, ifd0.get(TAG.exifIfd), little);
  if (pointer === undefined) return info;
  const exif = readIfd(tiff, pointer, little);
  const taken = text(tiff, exif.get(TAG.dateTimeOriginal));
  if (taken && exifDateTimeMs(taken) !== null) {
    info.dateTimeOriginal = taken;
    const subSec = text(tiff, exif.get(TAG.subSecTimeOriginal), 9);
    if (subSec && /^\d{1,9}$/.test(subSec)) info.subSecTimeOriginal = subSec;
  }
  const focal = exif.get(TAG.focalLength);
  if (focal?.type === TYPE.rational) {
    const numerator = u32(tiff, focal.at, little), denominator = u32(tiff, focal.at + 4, little);
    if (numerator > 0 && denominator > 0 && numerator / denominator <= 10_000) info.focalLength = { numerator, denominator };
  }
  const focal35 = integer(tiff, exif.get(TAG.focalLength35mm), little);
  if (focal35 !== undefined && focal35 > 0 && focal35 <= 0xffff) info.focalLength35mm = focal35;
  return info;
}

// ---------------------------------------------------------------------------------------------
// JPEG: read the capture time, write the APP1 segment

const isExifHeader = (b: Uint8Array, i: number) =>
  i + 6 <= b.length && b[i] === 0x45 && b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 && b[i + 4] === 0 && b[i + 5] === 0;

/** The TIFF structure of a JPEG's APP1 "Exif" segment, from the file's first bytes; null if none. */
export function jpegExifTiff(b: Uint8Array): Uint8Array | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 4 <= b.length;) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; } // fill byte
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; } // no payload
    if (marker === 0xd9 || marker === 0xda) return null; // end of image, or scan data: metadata is over
    const length = u16(b, i + 2);
    if (length < 2) return null;
    if (marker === 0xe1 && isExifHeader(b, i + 4)) {
      const tiff = b.subarray(i + 10, Math.min(b.length, i + 2 + length));
      return isTiff(tiff, 0) ? tiff : null;
    }
    i += 2 + length;
  }
  return null;
}

/** Capture time (ms, camera wall clock read as UTC) from a JPEG header's DateTimeOriginal; null if absent. */
export function jpegCaptureTime(header: Uint8Array): number | null {
  const tiff = jpegExifTiff(header);
  const info = tiff && readCameraExif(tiff);
  return info?.dateTimeOriginal ? exifDateTimeMs(info.dateTimeOriginal, info.subSecTimeOriginal) : null;
}

type Field = { tag: number; type: number; count: number; value: Uint8Array };
const ascii = (tag: number, s: string): Field => ({ tag, type: TYPE.ascii, count: s.length + 1, value: Uint8Array.from([...s].map(c => c.charCodeAt(0)).concat(0)) });
const short = (tag: number, v: number): Field => ({ tag, type: TYPE.short, count: 1, value: Uint8Array.of(v >> 8, v & 255) });
const long = (tag: number, v: number): Field => ({ tag, type: TYPE.long, count: 1, value: Uint8Array.of(v >>> 24, (v >> 16) & 255, (v >> 8) & 255, v & 255) });
const rational = (tag: number, n: number, d: number): Field => {
  const value = new Uint8Array(8);
  new DataView(value.buffer).setUint32(0, n);
  new DataView(value.buffer).setUint32(4, d);
  return { tag, type: TYPE.rational, count: 1, value };
};

const padded = (n: number) => n + (n & 1);
/** Bytes an IFD takes: count, 12-byte entries, next-IFD offset, then values over 4 bytes (word-aligned). */
const ifdSize = (fields: readonly Field[]) => 2 + 12 * fields.length + 4 + fields.reduce((n, f) => n + (f.value.length > 4 ? padded(f.value.length) : 0), 0);

/** Writes a big-endian IFD at `at` (offsets are relative to the TIFF start, i.e. `out`). */
function writeIfd(out: Uint8Array, at: number, fields: readonly Field[]): void {
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const sorted = [...fields].sort((a, b) => a.tag - b.tag); // TIFF requires ascending tags
  view.setUint16(at, sorted.length);
  let data = at + 2 + 12 * sorted.length + 4;
  sorted.forEach((f, k) => {
    const e = at + 2 + 12 * k;
    view.setUint16(e, f.tag);
    view.setUint16(e + 2, f.type);
    view.setUint32(e + 4, f.count);
    if (f.value.length <= 4) out.set(f.value, e + 8); // small values sit in the entry, left-justified
    else {
      view.setUint32(e + 8, data);
      out.set(f.value, data);
      data += padded(f.value.length);
    }
  });
  view.setUint32(at + 2 + 12 * sorted.length, 0); // no next IFD
}

/**
 * A complete APP1 "Exif" segment (marker included) carrying Make, Model, Orientation = 1 and, in
 * the Exif IFD, ExifVersion, DateTimeOriginal (+ SubSecTimeOriginal), FocalLength and
 * FocalLengthIn35mmFilm when known. Big-endian TIFF. No location fields.
 */
export function exifApp1(info: CameraExif): Uint8Array<ArrayBuffer> {
  const exifFields: Field[] = [];
  if (info.dateTimeOriginal && exifDateTimeMs(info.dateTimeOriginal) !== null) {
    exifFields.push(ascii(TAG.dateTimeOriginal, info.dateTimeOriginal));
    if (info.subSecTimeOriginal && /^\d{1,9}$/.test(info.subSecTimeOriginal)) exifFields.push(ascii(TAG.subSecTimeOriginal, info.subSecTimeOriginal));
  }
  const focal = info.focalLength;
  if (focal && focal.numerator > 0 && focal.denominator > 0 && focal.numerator <= 0xffffffff && focal.denominator <= 0xffffffff) {
    exifFields.push(rational(TAG.focalLength, focal.numerator, focal.denominator));
  }
  if (info.focalLength35mm && info.focalLength35mm > 0 && info.focalLength35mm <= 0xffff) exifFields.push(short(TAG.focalLength35mm, Math.round(info.focalLength35mm)));
  if (exifFields.length) exifFields.push({ tag: TAG.exifVersion, type: TYPE.undefined, count: 4, value: Uint8Array.from([..."0232"].map(c => c.charCodeAt(0))) });

  const clean = (s: string | undefined) => s?.replace(/[^\x20-\x7e]/g, "").trim().slice(0, MAX_TEXT) || undefined;
  const make = clean(info.make), model = clean(info.model);
  const ifd0: Field[] = [short(TAG.orientation, 1)];
  if (make) ifd0.push(ascii(TAG.make, make));
  if (model) ifd0.push(ascii(TAG.model, model));
  const ifd0At = 8;
  // The pointer's value is known once IFD0's size is; its own size does not depend on the value.
  const exifAt = ifd0At + ifdSize(exifFields.length ? [...ifd0, long(TAG.exifIfd, 0)] : ifd0);
  if (exifFields.length) ifd0.push(long(TAG.exifIfd, exifAt));
  const tiffLength = exifAt + (exifFields.length ? ifdSize(exifFields) : 0);

  const segment = new Uint8Array(4 + 6 + tiffLength);
  const view = new DataView(segment.buffer);
  view.setUint16(0, 0xffe1);
  view.setUint16(2, segment.length - 2); // the length counts itself, not the marker
  segment.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4); // "Exif\0\0"
  const tiff = segment.subarray(10);
  tiff.set([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, ifd0At]); // "MM", 42, offset of IFD0
  writeIfd(tiff, ifd0At, ifd0);
  if (exifFields.length) writeIfd(tiff, exifAt, exifFields);
  return segment;
}

/**
 * Where to insert an APP1 segment into a JPEG: after SOI and any APP0 (JFIF) segments, as the
 * EXIF standard expects. `head` is the start of the file. Null when it is not a JPEG, its start
 * cannot be walked, or it already has an Exif segment (it is then left unchanged).
 */
export function exifInsertionPoint(head: Uint8Array): number | null {
  if (head.length < 4 || head[0] !== 0xff || head[1] !== 0xd8) return null;
  let insert = 2, afterApp0 = true;
  for (let i = 2; ; ) {
    if (i + 4 > head.length || head[i] !== 0xff) return null;
    const marker = head[i + 1];
    const metadata = (marker >= 0xe0 && marker <= 0xef) || marker === 0xfe; // APPn or COM
    if (!metadata) return insert;
    const length = u16(head, i + 2);
    if (length < 2) return null;
    if (marker === 0xe1 && isExifHeader(head, i + 4)) return null;
    i += 2 + length;
    if (afterApp0 && marker === 0xe0) insert = i;
    else afterApp0 = false;
  }
}
