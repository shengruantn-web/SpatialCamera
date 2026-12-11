// Unit tests for location removal before upload (lib/capture-prep/location.ts, S19).
// Fixtures are real JPEGs whose metadata ExifTool wrote:
//   gps-little-endian.jpg  II Exif with a GPS IFD, an Exif thumbnail that has its own GPS IFD,
//                          XMP (exif:GPSLatitude, photoshop:City/Country) and IPTC (City, Country)
//   gps-big-endian.jpg     MM Exif with a GPS IFD
//   no-location.jpg        II Exif, XMP and IPTC with no place in them
//   rotated-exif6.jpg      MM Exif with only Orientation = 6; no GPS, XMP or IPTC
// The other cases splice hand-built segments into these files: a GPS pointer below IFD0, XMP in a
// default namespace, extended XMP, an MPF index, and a comment that holds bytes shaped like an APP1.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

let m;
before(async () => {
  const result = await build({
    stdin: { contents: `export * from "./lib/capture-prep/location.ts"; export * from "./lib/capture-prep/exif.ts"; export { jpegInfo } from "./lib/capture-prep/dimensions.ts";`, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral',
  });
  m = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
});

const fixture = name => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const WITH_GPS = ['gps-little-endian.jpg', 'gps-big-endian.jpg'];
const stripped = bytes => { const copy = bytes.slice(); return { out: copy, changed: m.removeLocation(copy) }; };
const latin1 = s => Buffer.from(s, 'latin1');

/** Tags of every IFD reachable from each APP1 Exif segment found anywhere in the file (thumbnails included). */
function exifTags(bytes) {
  const b = Buffer.from(bytes), found = [];
  for (let i = b.indexOf('Exif\0\0', 0, 'latin1'); i !== -1; i = b.indexOf('Exif\0\0', i + 1, 'latin1')) {
    if (b[i - 4] !== 0xff || b[i - 3] !== 0xe1) continue;
    const t = b.subarray(i + 6), little = t.toString('latin1', 0, 2) === 'II';
    const r16 = o => little ? t.readUInt16LE(o) : t.readUInt16BE(o), r32 = o => little ? t.readUInt32LE(o) : t.readUInt32BE(o);
    const tags = [], queue = [r32(4)], seen = new Set();
    while (queue.length) {
      const ifd = queue.shift();
      if (!ifd || seen.has(ifd) || ifd + 2 > t.length) continue;
      seen.add(ifd);
      const count = r16(ifd);
      for (let k = 0; k < count; k++) {
        const tag = r16(ifd + 2 + 12 * k);
        tags.push(tag);
        if (tag === 0x8769 || tag === 0x8825 || tag === 0xa005) queue.push(r32(ifd + 2 + 12 * k + 8));
      }
      queue.push(r32(ifd + 2 + 12 * count));
    }
    found.push(tags);
  }
  return found;
}

/** The header segments of the JPEG at the start of `b`, up to its SOS marker. */
function segments(b) {
  const found = [];
  let i = 2;
  for (; b[i + 1] !== 0xda; i += 2 + ((b[i + 2] << 8) | b[i + 3])) found.push({ marker: b[i + 1], payload: i + 4, end: i + 2 + ((b[i + 2] << 8) | b[i + 3]) });
  return { found, scan: i };
}
const primaryScan = b => segments(b).scan;

/** `jpeg` with `added` ([marker, payload] pairs) inserted after SOI and its segments with a marker in `drop` left out. */
function withSegments(jpeg, added, drop = []) {
  const parts = [jpeg.subarray(0, 2)];
  for (const [marker, payload] of added) {
    const head = Buffer.from([0xff, marker, 0, 0]);
    head.writeUInt16BE(payload.length + 2, 2);
    parts.push(head, payload);
  }
  const { found, scan } = segments(jpeg);
  for (const s of found) if (!drop.includes(s.marker)) parts.push(jpeg.subarray(s.payload - 4, s.end));
  parts.push(jpeg.subarray(scan));
  return new Uint8Array(Buffer.concat(parts));
}

/** A big-endian Exif TIFF: IFD0 (Orientation 6) → Exif IFD → [Interop IFD →] GPS IFD with GPSLatitude 48° 51′ 30″ N. */
function gpsBelow(parent) {
  const t = Buffer.alloc(200), exif = 38, interop = 56, gps = parent === 'interop' ? 86 : 56, latitude = gps + 30;
  const ifd = (at, entries) => {
    t.writeUInt16BE(entries.length, at);
    entries.forEach(([tag, type, count, value], k) => {
      const e = at + 2 + 12 * k;
      t.writeUInt16BE(tag, e); t.writeUInt16BE(type, e + 2); t.writeUInt32BE(count, e + 4); t.writeUInt32BE(value, e + 8);
    });
  };
  t.write('MM\0*', 0, 'latin1');
  t.writeUInt32BE(8, 4);
  ifd(8, [[0x0112, 3, 1, 6 << 16], [0x8769, 4, 1, exif]]);
  ifd(exif, [parent === 'interop' ? [0xa005, 4, 1, interop] : [0x8825, 4, 1, gps]]);
  if (parent === 'interop') ifd(interop, [[0x0001, 2, 4, 0x52393800], [0x8825, 4, 1, gps]]);
  ifd(gps, [[0x0001, 2, 2, 0x4e000000], [0x0002, 5, 3, latitude]]);
  [48, 1, 51, 1, 30, 1].forEach((v, k) => t.writeUInt32BE(v, latitude + 4 * k));
  return Buffer.concat([latin1('Exif\0\0'), t.subarray(0, latitude + 24)]);
}

const XMP_PACKET = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
  '<rdf:Description rdf:about=""><GPSLatitude xmlns="http://ns.adobe.com/exif/1.0/">48,51.5022N</GPSLatitude>' +
  '</rdf:Description></rdf:RDF></x:xmpmeta>';
const xmp = packet => Buffer.concat([latin1('http://ns.adobe.com/xap/1.0/\0'), latin1(packet)]);
const extendedXmp = (guid, offset, text) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(64, 0);
  head.writeUInt32BE(offset, 4);
  return Buffer.concat([latin1('http://ns.adobe.com/xmp/extension/\0'), latin1(guid.repeat(32)), head, latin1(text)]);
};
/** A Photoshop APP13 payload with one IPTC dataset, 2:05 ObjectName, which names no place. */
const photoshop = () => {
  const iptc = Buffer.concat([Buffer.from([0x1c, 2, 5, 0, 9]), latin1('Courtyard')]), size = Buffer.alloc(4);
  size.writeUInt32BE(iptc.length);
  return Buffer.concat([latin1('Photoshop 3.0\0'), latin1('8BIM'), Buffer.from([4, 4, 0, 0]), size, iptc, Buffer.alloc(iptc.length & 1)]);
};

/** `primary` with an MPF APP2 index naming `secondary`, appended after it, as the second image. */
function withMpf(primary, secondary, offsetError = 0) {
  const t = Buffer.alloc(82);
  t.write('MM\0*', 0, 'latin1');
  t.writeUInt32BE(8, 4);
  t.writeUInt16BE(3, 8);
  [[0xb000, 7, 4, 0x30313030], [0xb001, 4, 1, 2], [0xb002, 7, 32, 50]].forEach(([tag, type, count, value], k) => {
    const e = 10 + 12 * k;
    t.writeUInt16BE(tag, e); t.writeUInt16BE(type, e + 2); t.writeUInt32BE(count, e + 4); t.writeUInt32BE(value, e + 8);
  });
  const head = withSegments(primary, [[0xe2, Buffer.concat([latin1('MPF\0'), t])]]), mpfTiff = 2 + 4 + 4;
  t.writeUInt32BE(0x20030000, 50); t.writeUInt32BE(head.length, 54);
  t.writeUInt32BE(secondary.length, 70); t.writeUInt32BE(head.length - mpfTiff + offsetError, 74);
  return new Uint8Array(Buffer.concat([withSegments(primary, [[0xe2, Buffer.concat([latin1('MPF\0'), t])]]), secondary]));
}

/** gps-big-endian.jpg with a comment whose text starts like an XMP APP1 that names a place and runs past the end of the file. */
const commentWithFakeXmp = () => withSegments(fixture('gps-big-endian.jpg'),
  [[0xfe, Buffer.concat([Buffer.from([0xff, 0xe1, 0xff, 0xff]), xmp('<exif:GPSLatitude>48,51.5022N</exif:GPSLatitude>')])]]);

/** Every hand-built case, by file name, for ExifTool. */
const crafted = () => ({
  'gps-in-exif-ifd.jpg': withSegments(fixture('rotated-exif6.jpg'), [[0xe1, gpsBelow('exif')]], [0xe1]),
  'gps-in-interop-ifd.jpg': withSegments(fixture('rotated-exif6.jpg'), [[0xe1, gpsBelow('interop')]], [0xe1]),
  'xmp-default-namespace.jpg': withSegments(fixture('rotated-exif6.jpg'), [[0xe1, xmp(XMP_PACKET)]]),
  'comment.jpg': commentWithFakeXmp(),
  'mpf.jpg': withMpf(fixture('rotated-exif6.jpg'), fixture('gps-big-endian.jpg')),
});

const camera = bytes => ({ exif: m.readCameraExif(m.jpegExifTiff(bytes)), info: m.jpegInfo(bytes) });
const outside = (changed, length) => {
  const keep = [];
  let at = 0;
  for (const r of changed) { keep.push([at, r.offset]); at = r.offset + r.length; }
  keep.push([at, length]);
  return keep;
};
const sharp = await import('sharp').then(module => module.default, () => null);
const hasExiftool = (() => { try { execFileSync('exiftool', ['-ver'], { stdio: 'pipe' }); return true; } catch { return false; } })();

test('the fixtures carry location where expected (else the tests below prove nothing)', () => {
  const tags = exifTags(fixture('gps-little-endian.jpg'));
  assert.equal(tags.length, 2, 'the photo and its Exif thumbnail');
  assert.ok(tags.every(list => list.includes(0x8825) && list.includes(0x0002)), 'both have a GPS IFD with GPSLatitude');
  assert.ok(exifTags(fixture('gps-big-endian.jpg'))[0].includes(0x8825));
  const text = Buffer.from(fixture('gps-little-endian.jpg')).toString('latin1');
  for (const needle of ['exif:GPSLatitude', 'photoshop:City', 'Paris', 'France']) assert.ok(text.includes(needle), needle);
});

test('removeLocation drops the GPS IFD in both byte orders; orientation, make, model, focal length and time stay', () => {
  for (const name of WITH_GPS) {
    const before = fixture(name), { out, changed } = stripped(before);
    assert.ok(changed.length > 0, name);
    assert.equal(out.length, before.length, `${name}: same size`);
    for (const tags of exifTags(out)) assert.ok(!tags.includes(0x8825) && !tags.includes(0x0002), `${name}: no GPS pointer or GPS tags`);
    assert.deepEqual(camera(out), camera(before), `${name}: camera fields`);
    for (const [from, to] of outside(changed, out.length)) assert.deepEqual(out.subarray(from, to), before.subarray(from, to), `${name}: untouched outside the changed ranges`);
    assert.ok(changed.every(r => r.offset + r.length <= primaryScan(before)), `${name}: nothing from the start of the image data changes`);
  }
  assert.deepEqual(camera(stripped(fixture('gps-little-endian.jpg')).out).exif, {
    make: 'Apple', model: 'iPhone 15 Pro', focalLength: { numerator: 1353, denominator: 200 }, focalLength35mm: 24,
    dateTimeOriginal: '2026:05:01 10:20:30', subSecTimeOriginal: '123',
  });
  assert.equal(camera(stripped(fixture('gps-little-endian.jpg')).out).info.orientation, 6);
});

test('removeLocation drops a GPS pointer kept in the Exif IFD or the Interop IFD', () => {
  for (const [name, before] of Object.entries(crafted()).filter(([name]) => name.startsWith('gps-in-'))) {
    assert.ok(exifTags(before)[0].includes(0x0002), `${name}: GPSLatitude is reachable before`);
    const { out, changed } = stripped(before);
    assert.ok(!exifTags(out)[0].some(tag => tag === 0x8825 || tag === 0x0002), `${name}: no GPS pointer or GPS tags`);
    assert.equal(camera(out).info.orientation, 6, `${name}: orientation`);
    assert.ok(changed.every(r => r.offset + r.length <= primaryScan(before)), `${name}: image data untouched`);
  }
});

test('removeLocation blanks every XMP, extended-XMP and Photoshop/IPTC segment whole, whether or not it names a place', () => {
  const split = withSegments(fixture('rotated-exif6.jpg'), [
    [0xe1, xmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>')],
    [0xe1, extendedXmp('A', 0, '<rdf:Description exif:G')],
    [0xe1, extendedXmp('B', 0, 'x')],
    [0xe1, extendedXmp('A', 23, 'PSLatitude="48,51.5022N"/>')],
    [0xe1, xmp(XMP_PACKET)],
    [0xed, photoshop()],
  ]);
  for (const [name, before] of [['split extended XMP', split], ['no-location.jpg', fixture('no-location.jpg')], ['gps-little-endian.jpg', fixture('gps-little-endian.jpg')]]) {
    const { out } = stripped(before), { found } = segments(before), text = s => Buffer.from(before.subarray(s.payload, s.end)).toString('latin1');
    const blanked = found.filter(s => (s.marker === 0xe1 && /^http:\/\/ns\.adobe\.com\/(xap\/1\.0|xmp\/extension)\/\0/.test(text(s))) || (s.marker === 0xed && text(s).startsWith('Photoshop 3.0\0')));
    assert.ok(blanked.length > 0, name);
    for (const s of blanked) assert.ok(out.subarray(s.payload, s.end).every(byte => byte === 0), `${name}: the segment at ${s.payload} is blanked`);
    for (const s of found.filter(s => !blanked.includes(s) && !text(s).startsWith('Exif\0\0'))) {
      assert.deepEqual(out.subarray(s.payload - 4, s.end), before.subarray(s.payload - 4, s.end), `${name}: the segment at ${s.payload} is kept`);
    }
    assert.deepEqual(out.subarray(0, 4), before.subarray(0, 4));
    assert.deepEqual(out.subarray(primaryScan(before)), before.subarray(primaryScan(before)), `${name}: image data untouched`);
    assert.deepEqual(camera(out), camera(before), `${name}: camera fields`);
  }
  assert.deepEqual(m.jpegExifTiff(stripped(fixture('no-location.jpg')).out), m.jpegExifTiff(fixture('no-location.jpg')), 'Exif without GPS is kept byte for byte');
});

test('removeLocation never reads inside a segment: an APP1 lookalike in a comment leaves the comment and the pixels alone', () => {
  const before = commentWithFakeXmp(), { out, changed } = stripped(before);
  const comment = segments(before).found.find(s => s.marker === 0xfe);
  assert.deepEqual(out.subarray(comment.payload, comment.end), before.subarray(comment.payload, comment.end), 'the comment is unchanged');
  assert.deepEqual(out.subarray(primaryScan(before)), before.subarray(primaryScan(before)), 'image data untouched');
  assert.ok(changed.length > 0 && !exifTags(out)[0].includes(0x8825), 'the real GPS IFD still goes');
});

test('a decoder gets the same pixels from every cleaned case', { skip: !sharp && 'sharp is not installed' }, async () => {
  const pixels = bytes => sharp(bytes, { failOn: 'warning' }).raw().toBuffer();
  const cases = { ...Object.fromEntries(WITH_GPS.map(name => [name, fixture(name)])), ...crafted() };
  for (const [name, bytes] of Object.entries(cases)) assert.deepEqual(await pixels(stripped(bytes).out), await pixels(bytes), name);
});

test('removeLocation leaves a photo with no GPS, XMP or IPTC byte for byte', () => {
  for (const before of [fixture('rotated-exif6.jpg'), withSegments(fixture('rotated-exif6.jpg'), [[0xfe, latin1('GPSLatitude 48,51.5022N')]])]) {
    const { out, changed } = stripped(before);
    assert.deepEqual(changed, []);
    assert.deepEqual(out, before);
  }
  assert.deepEqual(stripped(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)).changed, [], 'not a JPEG');
});

test('removeLocation is deterministic and idempotent', () => {
  for (const name of WITH_GPS) {
    const first = stripped(fixture(name)), second = stripped(fixture(name));
    assert.deepEqual(first.out, second.out, name);
    assert.deepEqual(first.changed, second.changed, name);
    assert.deepEqual(stripped(first.out).changed, [], `${name}: nothing left to remove`);
  }
});

test('removeLocation cleans the secondary images an MPF index declares, and only those', () => {
  const primary = fixture('rotated-exif6.jpg'), secondary = fixture('gps-big-endian.jpg');
  const joined = withMpf(primary, secondary), start = joined.length - secondary.length, { out, changed } = stripped(joined);
  assert.ok(changed.length > 0 && changed.every(r => r.offset >= start));
  assert.deepEqual(out.subarray(0, start), joined.subarray(0, start));
  assert.deepEqual(out.subarray(start), stripped(secondary).out);
  const misplaced = withMpf(primary, secondary, 1);
  assert.deepEqual(stripped(misplaced).changed, [], 'an index entry that does not land on an SOI marker is skipped');
});

test('removeLocation survives truncation and bad pointers without throwing or touching image data', () => {
  const full = fixture('gps-little-endian.jpg');
  for (let length = 0; length <= full.length; length += 7) assert.doesNotThrow(() => m.removeLocation(full.slice(0, length)), `length ${length}`);
  const bad = fixture('gps-big-endian.jpg'), tiff = Buffer.from(bad).indexOf('Exif\0\0', 0, 'latin1') + 6;
  const view = new DataView(bad.buffer, bad.byteOffset), ifd0 = tiff + view.getUint32(tiff + 4);
  for (let k = 0; k < view.getUint16(ifd0); k++) if (view.getUint16(ifd0 + 2 + 12 * k) === 0x8825) view.setUint32(ifd0 + 2 + 12 * k + 8, 0xfffffff0);
  const { out, changed } = stripped(bad);
  assert.deepEqual(changed, [{ offset: ifd0, length: 2 + 12 * view.getUint16(ifd0) + 4 }], 'only the pointer goes');
  assert.ok(!exifTags(out)[0].includes(0x8825));
});

test('withoutLocation: same name, type, size and date; unchanged spans come from the original file', async () => {
  const before = fixture('gps-little-endian.jpg');
  const file = new File([before], 'IMG_0001.JPG', { type: 'image/jpeg', lastModified: 1_700_000_000_000 });
  const clean = await m.withoutLocation(file);
  assert.notEqual(clean, file);
  assert.deepEqual([clean.name, clean.type, clean.size, clean.lastModified], [file.name, file.type, file.size, file.lastModified]);
  assert.deepEqual(new Uint8Array(await clean.arrayBuffer()), stripped(before).out);
  const plain = new File([fixture('rotated-exif6.jpg')], 'plain.jpg', { type: 'image/jpeg' });
  assert.equal(await m.withoutLocation(plain), plain, 'no GPS, XMP or IPTC: the same File');
  const png = new File([before], 'x.png', { type: 'image/png' });
  assert.equal(await m.withoutLocation(png), png, 'only JPEGs are read');
});

test('ExifTool, an independent reader, finds no location after removal and no new format problem', { skip: !hasExiftool && 'exiftool is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'location-'));
  const read = (path, ...args) => JSON.parse(execFileSync('exiftool', ['-j', '-a', '-G1', '-ee', ...args, path], { encoding: 'utf8' }))[0];
  const located = tags => Object.keys(tags).filter(k => /GPS|City|Country|Location/i.test(k));
  const embedded = (path, tag) => {
    const bytes = execFileSync('exiftool', ['-b', `-${tag}`, path]);
    if (!bytes.length) return null;
    writeFileSync(join(dir, 'embedded.jpg'), bytes);
    return read(join(dir, 'embedded.jpg'));
  };
  try {
    const cases = { ...Object.fromEntries(WITH_GPS.map(name => [name, fixture(name)])), ...crafted() };
    for (const [name, bytes] of Object.entries(cases)) {
      const path = join(dir, name);
      writeFileSync(path, bytes);
      const original = read(path), problems = tags => [tags['ExifTool:Error'], tags['ExifTool:Warning']];
      const mpImage = embedded(path, 'MPImage2');
      assert.ok(located(original).length > 0 || (mpImage && located(mpImage).length > 0), `${name}: ExifTool sees a location before removal`);
      writeFileSync(path, stripped(bytes).out);
      const tags = read(path);
      assert.deepEqual(located(tags), [], name);
      assert.deepEqual(problems(tags), problems(original), `${name}: same ExifTool errors and warnings as before`);
      for (const tag of ['ThumbnailImage', 'MPImage2']) {
        const inner = embedded(path, tag);
        if (inner) assert.deepEqual(located(inner), [], `${name}: ${tag}`);
      }
    }
    for (const name of WITH_GPS) {
      const keys = Object.keys(read(join(dir, name)));
      for (const key of ['IFD0:Make', 'IFD0:Model', 'IFD0:Orientation', 'ExifIFD:FocalLength', 'ExifIFD:FocalLengthIn35mmFormat']) assert.ok(keys.includes(key), `${name}: ${key}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
