/**
 * Removes location from a JPEG before upload (S19). Pure byte work: runs in the browser and in
 * node tests.
 *
 * Each image is read segment by segment, from its SOI marker to its first SOS marker, and no
 * payload is searched for markers. The images are the photo, its Exif thumbnail and the secondary
 * images its MPF index declares (gain maps, previews). In each:
 *  - APP1 "Exif": every pointer to a GPS IFD (tag 0x8825) in IFD0, IFD1, the Exif IFD or the
 *    Interop IFD is removed, and the GPS IFD and its values are zeroed. Orientation, make, model,
 *    focal length and capture time stay.
 *  - APP1 XMP, APP1 extended XMP and APP13 Photoshop/IPTC are zeroed whole, marker and length kept.
 * Everything is overwritten in place, so the file keeps its size and every offset in it
 * (MakerNotes, MPF offsets) stays valid. The result depends only on the input bytes.
 */
import { isTiff, TYPE_SIZE, type ByteRange } from "./exif";

const GPS_IFD = 0x8825;
const EXIF_IFD = 0x8769;
const INTEROP_IFD = 0xa005;
const THUMBNAIL_OFFSET = 0x0201;
const THUMBNAIL_LENGTH = 0x0202;
const MP_ENTRY = 0xb002;
const MAX_GPS_ENTRIES = 64;

const bytesOf = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));
const EXIF = bytesOf("Exif\0\0");
const XMP = bytesOf("http://ns.adobe.com/xap/1.0/\0");
const XMP_EXTENSION = bytesOf("http://ns.adobe.com/xmp/extension/\0");
const PHOTOSHOP = bytesOf("Photoshop 3.0\0");
const MPF = bytesOf("MPF\0");

type Segment = { marker: number; payload: number; end: number };

const startsWith = ({ payload, end }: Segment, b: Uint8Array, prefix: Uint8Array) =>
  payload + prefix.length <= end && prefix.every((c, k) => b[payload + k] === c);

/** The header segments of the JPEG at `start` (an SOI marker), and where they stop: at SOS, EOI or bytes that are not a marker. */
function segments(b: Uint8Array, start: number, end: number): { found: Segment[]; stop: number } {
  const found: Segment[] = [];
  let i = start + 2;
  while (i + 4 <= end && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xda)) break;
    const length = (b[i + 2] << 8) | b[i + 3];
    if (length < 2) break;
    found.push({ marker, payload: i + 4, end: Math.min(end, i + 2 + length) });
    i += 2 + length;
  }
  return { found, stop: i };
}

/** A TIFF in `b` from `start` to `end`, read in its own byte order. */
function tiff(b: Uint8Array, start: number, end: number) {
  const t = b.subarray(start, end);
  if (!isTiff(t, 0)) return null;
  const view = new DataView(t.buffer, t.byteOffset, t.byteLength), little = t[0] === 0x49;
  return { t, view, little, short: (i: number) => view.getUint16(i, little), long: (i: number) => view.getUint32(i, little) };
}

/**
 * Removes every GPS IFD pointer reachable from IFD0 of the Exif TIFF at `start`, and zeroes the
 * GPS IFDs. Returns the Exif thumbnail's bounds, if it has one inside the TIFF.
 */
function removeGps(b: Uint8Array, start: number, end: number, changed: ByteRange[]): { start: number; end: number } | null {
  const r = tiff(b, start, end);
  if (!r) return null;
  const { t, view, little, short, long } = r;
  const zero = (from: number, to: number) => {
    t.fill(0, from, to);
    changed.push({ offset: start + from, length: to - from });
  };
  const zeroGpsIfd = (at: number) => {
    if (at < 8 || at + 2 > t.length) return;
    const count = short(at), size = 2 + 12 * count + 4;
    if (count > MAX_GPS_ENTRIES || at + size > t.length) return;
    for (let k = 0; k < count; k++) {
      const e = at + 2 + 12 * k, bytes = (TYPE_SIZE[short(e + 2)] ?? 0) * long(e + 4), value = long(e + 8);
      if (bytes > 4 && value >= 8 && value + bytes <= t.length) zero(value, value + bytes);
    }
    zero(at, at + size);
  };
  const queue = [long(4)], visited = new Set<number>();
  let thumbnail = 0, thumbnailLength = 0;
  while (queue.length) {
    const ifd = queue.shift()!;
    if (ifd < 8 || ifd + 2 > t.length || visited.has(ifd)) continue;
    visited.add(ifd);
    let count = short(ifd);
    const entries = ifd + 2;
    if (entries + 12 * count + 4 > t.length) continue;
    for (let k = 0; k < count;) {
      const e = entries + 12 * k, tag = short(e);
      if (tag === GPS_IFD) {
        zeroGpsIfd(long(e + 8));
        const tableEnd = entries + 12 * count + 4;
        t.copyWithin(e, e + 12, tableEnd);
        t.fill(0, tableEnd - 12, tableEnd);
        view.setUint16(ifd, --count, little);
        changed.push({ offset: start + ifd, length: tableEnd - ifd });
        continue;
      }
      if (tag === EXIF_IFD || tag === INTEROP_IFD) queue.push(long(e + 8));
      else if (tag === THUMBNAIL_OFFSET) thumbnail = long(e + 8);
      else if (tag === THUMBNAIL_LENGTH) thumbnailLength = long(e + 8);
      k++;
    }
    queue.push(long(entries + 12 * count));
  }
  return thumbnail >= 8 && thumbnail < t.length ? { start: start + thumbnail, end: start + Math.min(t.length, thumbnail + thumbnailLength) } : null;
}

/** Where the MPF index at `start` (its TIFF header) says the other images begin; offset 0 is the photo itself. */
function mpfImages(b: Uint8Array, start: number, end: number): number[] {
  const r = tiff(b, start, end);
  if (!r) return [];
  const { t, short, long } = r, ifd = long(4);
  if (ifd < 8 || ifd + 2 > t.length) return [];
  const images: number[] = [];
  for (let k = 0, count = short(ifd); k < count && ifd + 14 + 12 * k <= t.length; k++) {
    const e = ifd + 2 + 12 * k;
    if (short(e) !== MP_ENTRY) continue;
    for (let entry = long(e + 8), n = 0; n < long(e + 4) / 16 && entry + 16 * n + 12 <= t.length; n++) {
      const offset = long(entry + 16 * n + 8);
      if (offset) images.push(start + offset);
    }
  }
  return images;
}

/** Cleans the JPEG from `start` (which must be an SOI marker) to `end`; `primary` reads its MPF index too. */
function cleanImage(b: Uint8Array, start: number, end: number, changed: ByteRange[], primary: boolean) {
  if (start + 4 > end || b[start] !== 0xff || b[start + 1] !== 0xd8) return;
  const { found, stop } = segments(b, start, end), others: number[] = [];
  for (const s of found) {
    if (s.marker === 0xe1 && startsWith(s, b, EXIF)) {
      const thumbnail = removeGps(b, s.payload + EXIF.length, s.end, changed);
      if (thumbnail) cleanImage(b, thumbnail.start, thumbnail.end, changed, false);
    } else if ((s.marker === 0xe1 && (startsWith(s, b, XMP) || startsWith(s, b, XMP_EXTENSION))) || (s.marker === 0xed && startsWith(s, b, PHOTOSHOP))) {
      b.fill(0, s.payload, s.end);
      changed.push({ offset: s.payload, length: s.end - s.payload });
    } else if (primary && s.marker === 0xe2 && startsWith(s, b, MPF)) {
      others.push(...mpfImages(b, s.payload + MPF.length, s.end));
    }
  }
  for (const other of new Set(others)) if (other >= stop) cleanImage(b, other, b.length, changed, false);
}

function merge(ranges: ByteRange[]): ByteRange[] {
  const out: ByteRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.offset - b.offset)) {
    const last = out.at(-1);
    if (last && r.offset <= last.offset + last.length) last.length = Math.max(last.length, r.offset + r.length - last.offset);
    else out.push({ ...r });
  }
  return out;
}

/**
 * Overwrites the location metadata of a JPEG in place. Returns the byte ranges it changed, merged
 * and in file order; empty (and `bytes` untouched) when the file has no GPS, XMP or Photoshop/IPTC
 * metadata or is not a JPEG.
 */
export function removeLocation(bytes: Uint8Array): ByteRange[] {
  const changed: ByteRange[] = [];
  cleanImage(bytes, 0, bytes.length, changed, true);
  return merge(changed);
}

/**
 * The photo to upload: a JPEG without its location, or `file` itself when it has none. Unchanged
 * spans are slices of `file`, so a large photo stays backed by its file rather than by memory.
 */
export async function withoutLocation(file: File): Promise<File> {
  if (file.type !== "image/jpeg") return file;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const changed = removeLocation(bytes);
  if (!changed.length) return file;
  const parts: BlobPart[] = [];
  let at = 0;
  for (const { offset, length } of changed) {
    parts.push(file.slice(at, offset), bytes.slice(offset, offset + length));
    at = offset + length;
  }
  parts.push(file.slice(at));
  return new File(parts, file.name, { type: file.type, lastModified: file.lastModified });
}
