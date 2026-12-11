import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

let download;
before(async () => {
  const result = await build({ entryPoints: ['worker/download.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral' });
  download = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
});

/** The two values of a header, as a client reads them: `filename*` (decoded) wins when present. */
function parse(header) {
  const match = /^attachment; filename="([^"\\]*)"(?:; filename\*=UTF-8''([A-Za-z0-9!#$&+\-.^_`|~%]+))?$/.exec(header);
  assert.ok(match, `well-formed: ${header}`);
  const [, ascii, extended] = match;
  assert.match(ascii, /^[\x20-\x7e]+$/, 'filename is printable ASCII');
  assert.doesNotMatch(ascii, /%/, 'filename has no percent sequences');
  return { ascii, name: extended === undefined ? ascii : decodeURIComponent(extended) };
}

test('a plain name is used as it is, with no filename* parameter', () => {
  assert.equal(download.contentDisposition('Garden walk', 'ply'), 'attachment; filename="Garden walk.ply"');
  assert.equal(download.contentDisposition("Mum's (old) garden", 'mov'), 'attachment; filename="Mum\'s (old) garden.mov"');
});

test('a non-ASCII name travels in filename* as UTF-8, with an ASCII filename beside it', () => {
  assert.equal(download.contentDisposition('Café crème', 'ply'),
    "attachment; filename=\"Cafe creme.ply\"; filename*=UTF-8''Caf%C3%A9%20cr%C3%A8me.ply");
  assert.deepEqual(parse(download.contentDisposition('東京タワー', 'ply')), { ascii: 'spatial-capture.ply', name: '東京タワー.ply' });
  assert.deepEqual(parse(download.contentDisposition('Garden 🌿', 'mp4')), { ascii: 'Garden _.mp4', name: 'Garden 🌿.mp4' });
  // RFC 8187 attr-char excludes ' ( ) *, which encodeURIComponent leaves alone.
  assert.equal(download.contentDisposition("Café (Mum's)", 'ply'),
    "attachment; filename=\"Cafe (Mum's).ply\"; filename*=UTF-8''Caf%C3%A9%20%28Mum%27s%29.ply");
  assert.deepEqual(parse(download.contentDisposition('100% done', 'ply')), { ascii: '100_ done.ply', name: '100% done.ply' });
});

test('characters a file system refuses or that disguise the name are removed', () => {
  const names = {
    'Garden <wall>': 'Garden wall',
    'a/b\\c:d*e?f"g|h': 'a b c d e f g h',
    '../../etc/passwd': 'etc passwd',
    'line\nbreak\ttab': 'line break tab',
    'nul\u0000byte\u007f': 'nulbyte',
    'invoice‮gpj.exe': 'invoicegpj.exe',
    'iso⁦late⁩': 'isolate',
    'lone\uD800surrogate': 'lonesurrogate',
    '  trailing dots...  ': 'trailing dots',
    '.hidden': 'hidden',
    'Console': 'Console',
    'café': 'café',
  };
  for (const [input, stem] of Object.entries(names)) assert.equal(download.downloadStem(input), stem, JSON.stringify(input));
});

test('an empty, unusable or reserved name falls back to spatial-capture', () => {
  for (const input of ['', '   ', '...', '///', '‮', '\u0000', '<>', 'CON', 'nul.txt', 'com1', 'LPT9', 'aux ']) {
    assert.equal(download.downloadStem(input), 'spatial-capture', JSON.stringify(input));
    assert.equal(download.contentDisposition(input, 'ply'), 'attachment; filename="spatial-capture.ply"', JSON.stringify(input));
  }
});

test('a long name is cut to 100 characters without splitting a character', () => {
  assert.equal(download.downloadStem('x'.repeat(300)), 'x'.repeat(100));
  const leaves = download.downloadStem('🌿'.repeat(150));
  assert.equal(Array.from(leaves).length, 100);
  assert.equal(leaves, '🌿'.repeat(100));
  assert.equal(download.downloadStem(`${'a'.repeat(99)}. b`), 'a'.repeat(99), 'no trailing dot after the cut');
});

test('every header is well formed and names a safe file', () => {
  const names = ['Garden <wall>', 'Café crème', '東京タワー', 'invoice‮gpj.exe', 'a"b\\c', '100% done', 'lone\uDC00', '\u0000', 'Ünïcödé — “quotes”'];
  for (const input of names) {
    const { ascii, name } = parse(download.contentDisposition(input, 'ply'));
    for (const file of [ascii, name]) {
      assert.match(file, /\.ply$/);
      assert.doesNotMatch(file, /[<>:"/\\|?*\p{Cc}\p{Cs}\p{Bidi_Control}]|^[ .]/u, JSON.stringify(input));
    }
  }
});
