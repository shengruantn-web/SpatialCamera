/**
 * Removes location from a JPEG before upload (S19). Pure byte work: runs in the browser and in
 * node tests.
 *
 * The whole file is searched for metadata segments, so an Exif thumbnail and the secondary images
 * of a multi-picture file (gain maps, previews) are cleaned too:
 *  - APP1 "Exif": every IFD pointer to a GPS IFD (tag 0x8825) is removed and the GPS IFD and its
 *    values are zeroed. Orientation, make, model, focal length and capture time stay.
 *  - APP1 XMP and APP13 Photoshop/IPTC: a segment that names coordinates or a place is zeroed
 *    whole, marker and length kept.
 * Everything is overwritten in place, so the file keeps its size and every offset in it
 * (MakerNotes, multi-picture offsets) stays valid. The result depends only on the input bytes.
 */
import { isTiff, TYPE_SIZE, type ByteRange } from "./exif";

const GPS_IFD = 0x8825;
const MAX_GPS_ENTRIES = 64;
const IPTC_LOCATION_DATASETS = new Set([26, 27, 90, 92, 95, 100, 101]);
const XMP_LOCATION = /[\w-]+:(?:gps\w*|\w*latitude|\w*longitude|city|state|country\w*|location\w*|sublocation|provincestate|worldregion)\b/i;

const bytesOf = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));
const EXIF = bytesOf("Exif\0\0");
const XMP = bytesOf("http://ns.adobe.com/xap/1.0/\0");
const XMP_EXTENSION = bytesOf("http://ns.adobe.com/xmp/extension/\0");
const PHOTOSHOP = bytesOf("Photoshop 3.0\0");
const XMP_EXTENSION_HEADER = XMP_EXTENSION.length + 32 + 4 + 4;

const startsWith = (b: Uint8Array, at: number, prefix: Uint8Array) =>
  at + prefix.length <= b.length && prefix.every((c, k) => b[at + k] === c);
const latin1 = (b: Uint8Array) => new TextDecoder("latin1").decode(b);
const u16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

type Segment = { kind: "exif" | "xmp" | "xmpExtension" | "photoshop"; payload: number; end: number };

function metadataSegments(b: Uint8Array): Segment[] {
  const found: Segment[] = [];
  for (let i = b.indexOf(0xff); i !== -1 && i + 4 <= b.length; i = b.indexOf(0xff, i + 1)) {
    const marker = b[i + 1];
    if (marker !== 0xe1 && marker !== 0xed) continue;
    const payload = i + 4, end = Math.min(b.length, i + 2 + u16(b, i + 2));
    if (end <= payload) continue;
    const kind = marker === 0xed ? (startsWith(b, payload, PHOTOSHOP) ? "photoshop" : null)
      : startsWith(b, payload, EXIF) ? "exif"
        : startsWith(b, payload, XMP) ? "xmp"
          : startsWith(b, payload, XMP_EXTENSION) ? "xmpExtension" : null;
    if (kind) found.push({ kind, payload, end });
  }
  return found;
}

function removeGps(b: Uint8Array, start: number, end: number): ByteRange[] {
  const t = b.subarray(start, end);
  if (!isTiff(t, 0)) return [];
  const view = new DataView(t.buffer, t.byteOffset, t.byteLength), little = t[0] === 0x49;
  const short = (i: number) => view.getUint16(i, little), long = (i: number) => view.getUint32(i, little);
  const changed: ByteRange[] = [];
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
  const visited = new Set<number>();
  for (let ifd = long(4); ifd >= 8 && ifd + 2 <= t.length && !visited.has(ifd);) {
    visited.add(ifd);
    let count = short(ifd);
    const entries = ifd + 2;
    if (entries + 12 * count + 4 > t.length) break;
    for (let k = 0; k < count;) {
      const e = entries + 12 * k;
      if (short(e) !== GPS_IFD) { k++; continue; }
      zeroGpsIfd(long(e + 8));
      const tableEnd = entries + 12 * count + 4;
      t.copyWithin(e, e + 12, tableEnd);
      t.fill(0, tableEnd - 12, tableEnd);
      view.setUint16(ifd, --count, little);
      changed.push({ offset: start + ifd, length: tableEnd - ifd });
    }
    ifd = long(entries + 12 * count);
  }
  return changed;
}

function iptcNamesPlace(r: Uint8Array): boolean {
  for (let i = 0; i + 5 <= r.length;) {
    if (r[i] !== 0x1c) return false;
    const record = r[i + 1], dataset = r[i + 2];
    let length = u16(r, i + 3), data = i + 5;
    if (length & 0x8000) {
      const n = length & 0x7fff;
      if (n > 4 || data + n > r.length) return false;
      length = 0;
      for (let k = 0; k < n; k++) length = length * 256 + r[data + k];
      data += n;
    }
    if (record === 2 && IPTC_LOCATION_DATASETS.has(dataset)) return true;
    i = data + length;
  }
  return false;
}

function photoshopNamesPlace(p: Uint8Array): boolean {
  if (XMP_LOCATION.test(latin1(p))) return true;
  for (let i = PHOTOSHOP.length; i + 12 <= p.length;) {
    if (p[i] !== 0x38 || p[i + 1] !== 0x42 || p[i + 2] !== 0x49 || p[i + 3] !== 0x4d) return false;
    const id = u16(p, i + 4), sizeAt = i + 6 + ((p[i + 6] + 2) & ~1);
    if (sizeAt + 4 > p.length) return false;
    const size = u32(p, sizeAt), data = sizeAt + 4;
    if (id === 0x0404 && iptcNamesPlace(p.subarray(data, Math.min(p.length, data + size)))) return true;
    i = data + size + (size & 1);
  }
  return false;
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
 * and in file order; empty (and `bytes` untouched) when the file carries no location or is not a JPEG.
 */
export function removeLocation(bytes: Uint8Array): ByteRange[] {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return [];
  const segments = metadataSegments(bytes), changed: ByteRange[] = [];
  const blank = ({ payload, end }: Segment) => {
    bytes.fill(0, payload, end);
    changed.push({ offset: payload, length: end - payload });
  };
  const extensions = segments.filter(s => s.kind === "xmpExtension")
    .sort((a, b) => u32(bytes, a.payload + XMP_EXTENSION_HEADER - 4) - u32(bytes, b.payload + XMP_EXTENSION_HEADER - 4));
  const extensionText = extensions.map(s => latin1(bytes.subarray(s.payload + XMP_EXTENSION_HEADER, s.end))).join("");
  const extensionNamesPlace = XMP_LOCATION.test(extensionText);
  for (const segment of segments) {
    const payload = bytes.subarray(segment.payload, segment.end);
    if (segment.kind === "exif") changed.push(...removeGps(bytes, segment.payload + EXIF.length, segment.end));
    else if (segment.kind === "xmp" ? XMP_LOCATION.test(latin1(payload))
      : segment.kind === "xmpExtension" ? extensionNamesPlace
        : photoshopNamesPlace(payload)) blank(segment);
  }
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
