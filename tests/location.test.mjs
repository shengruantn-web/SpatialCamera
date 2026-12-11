// Unit tests for location removal before upload (lib/capture-prep/location.ts, S19).
// Fixtures are real JPEGs whose metadata ExifTool wrote:
//   gps-little-endian.jpg  II Exif with a GPS IFD, an Exif thumbnail that has its own GPS IFD,
//                          XMP (exif:GPSLatitude, photoshop:City/Country) and IPTC (City, Country)
//   gps-big-endian.jpg     MM Exif with a GPS IFD
//   no-location.jpg        II Exif, XMP and IPTC with no place in them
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
        if (tag === 0x8769 || tag === 0x8825) queue.push(r32(ifd + 2 + 12 * k + 8));
      }
      queue.push(r32(ifd + 2 + 12 * count));
    }
    found.push(tags);
  }
  return found;
}

/** Offset of the photo's own SOS marker, found by walking its segments. */
function primaryScan(b) {
  for (let i = 2; ; i += 2 + ((b[i + 2] << 8) | b[i + 3])) if (b[i + 1] === 0xda) return i;
}
const camera = bytes => ({ exif: m.readCameraExif(m.jpegExifTiff(bytes)), info: m.jpegInfo(bytes) });
const outside = (changed, length) => {
  const keep = [];
  let at = 0;
  for (const r of changed) { keep.push([at, r.offset]); at = r.offset + r.length; }
  keep.push([at, length]);
  return keep;
};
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

test('removeLocation blanks XMP and IPTC that name a place, and the Exif thumbnail loses its GPS too', () => {
  const { out } = stripped(fixture('gps-little-endian.jpg'));
  const text = Buffer.from(out).toString('latin1');
  for (const needle of ['GPS', 'Paris', 'France', 'photoshop:City', 'http://ns.adobe.com/xap/1.0/', 'Photoshop 3.0']) assert.ok(!text.includes(needle), needle);
  assert.equal(exifTags(out).length, 2, 'both Exif segments are still there');
});

test('removeLocation leaves a photo with no location byte for byte, including XMP and IPTC without a place', () => {
  for (const name of ['no-location.jpg', 'rotated-exif6.jpg']) {
    const before = fixture(name), { out, changed } = stripped(before);
    assert.deepEqual(changed, [], name);
    assert.deepEqual(out, before, name);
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

test('removeLocation cleans a secondary image after the first one ends (multi-picture files)', () => {
  const primary = fixture('no-location.jpg'), secondary = fixture('gps-big-endian.jpg');
  const joined = new Uint8Array([...primary, ...secondary]), { out, changed } = stripped(joined);
  assert.ok(changed.length > 0 && changed.every(r => r.offset >= primary.length));
  assert.deepEqual(out.subarray(0, primary.length), primary);
  assert.deepEqual(out.subarray(primary.length), stripped(secondary).out);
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
  const plain = new File([fixture('no-location.jpg')], 'plain.jpg', { type: 'image/jpeg' });
  assert.equal(await m.withoutLocation(plain), plain, 'no location: the same File');
  const png = new File([before], 'x.png', { type: 'image/png' });
  assert.equal(await m.withoutLocation(png), png, 'only JPEGs are read');
});

test('ExifTool, an independent reader, finds no location after removal', { skip: !hasExiftool && 'exiftool is not installed' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'location-'));
  try {
    for (const name of WITH_GPS) {
      const path = join(dir, name);
      writeFileSync(path, stripped(fixture(name)).out);
      const [tags] = JSON.parse(execFileSync('exiftool', ['-j', '-a', '-G1', '-ee', path], { encoding: 'utf8' }));
      const keys = Object.keys(tags);
      assert.deepEqual(keys.filter(k => /GPS|City|Country|Location/i.test(k)), [], name);
      for (const key of ['IFD0:Make', 'IFD0:Model', 'IFD0:Orientation', 'ExifIFD:FocalLength', 'ExifIFD:FocalLengthIn35mmFormat']) assert.ok(keys.includes(key), `${name}: ${key}`);
      const thumbnail = execFileSync('exiftool', ['-b', '-ThumbnailImage', path]);
      if (thumbnail.length) {
        writeFileSync(join(dir, 'thumb.jpg'), thumbnail);
        const [thumb] = JSON.parse(execFileSync('exiftool', ['-j', '-a', '-G1', join(dir, 'thumb.jpg')], { encoding: 'utf8' }));
        assert.deepEqual(Object.keys(thumb).filter(k => /GPS/.test(k)), [], `${name}: thumbnail`);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
