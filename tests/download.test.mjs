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

/** The rules every name a client may save meets (worker/download.ts), whatever the capture was called. */
function assertSafe(file, extension, input) {
  const label = `${JSON.stringify(input)} gave ${JSON.stringify(file)}`;
  assert.ok(file.endsWith(`.${extension}`), label);
  const stem = file.slice(0, -extension.length - 1);
  assert.doesNotMatch(stem, /^$|[<>:"/\\|?*\p{Cc}\p{Cs}\p{Bidi_Control}]|^[ .]|[ .]$/u, label);
  assert.doesNotMatch(stem, /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i, label);
  assert.ok(Buffer.byteLength(file) <= 255, `${label}: ${Buffer.byteLength(file)} bytes`);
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
  for (const [input, stem] of Object.entries(names)) assert.equal(parse(download.contentDisposition(input, 'ply')).name, `${stem}.ply`, JSON.stringify(input));
});

test('an empty, unusable or reserved name falls back to spatial-capture', () => {
  for (const input of ['', '   ', '...', '///', '‮', '\u0000', '<>', 'CON', 'nul.txt', 'com1', 'LPT9', 'aux ']) {
    assert.equal(download.contentDisposition(input, 'ply'), 'attachment; filename="spatial-capture.ply"', JSON.stringify(input));
  }
});

test('the ASCII filename meets the same rules after compatibility folding, which can bring back what was removed', () => {
  // Fullwidth quotes fold to ASCII quotes, which would close the quoted value and add a second filename parameter.
  assert.deepEqual(parse(download.contentDisposition('a＂; filename=＂evil', 'ply')), { ascii: 'a ; filename= evil.ply', name: 'a＂; filename=＂evil.ply' });
  // Ó folds to O, which makes a Windows device name of the ASCII version only.
  assert.equal(download.contentDisposition('CÓN', 'ply'), "attachment; filename=\"spatial-capture.ply\"; filename*=UTF-8''C%C3%93N.ply");
  // … folds to three dots, which would hide the file on macOS and Linux.
  assert.deepEqual(parse(download.contentDisposition('…hidden', 'ply')), { ascii: 'hidden.ply', name: '…hidden.ply' });
});

test('line breaks in a name become single spaces, so the header stays on one line', () => {
  for (const input of ['Garden\r\nwalk', 'Garden\rwalk', 'Garden\nwalk', '\r\nGarden\u2028walk\r\n']) {
    assert.equal(download.contentDisposition(input, 'ply'), 'attachment; filename="Garden walk.ply"', JSON.stringify(input));
  }
  assert.equal(download.contentDisposition('Café\r\ncrème', 'ply'), "attachment; filename=\"Cafe creme.ply\"; filename*=UTF-8''Caf%C3%A9%20cr%C3%A8me.ply");
});

test('each file name is at most 255 bytes of UTF-8, the extension included', () => {
  // NFC keeps each क़ as two code points (क and a nukta), six bytes: 80 of them made a 304-byte name.
  assert.deepEqual(parse(download.contentDisposition('\u0958'.repeat(80), 'ply')), { ascii: 'spatial-capture.ply', name: `${'\u0915\u093c'.repeat(41)}.ply` });
  // Folding lengthens the ASCII name: each Ⅷ (3 bytes) becomes VIII. 80 of them made a 324-byte name.
  assert.deepEqual(parse(download.contentDisposition('Ⅷ'.repeat(80), 'ply')), { ascii: `${'VIII'.repeat(62)}VII.ply`, name: `${'Ⅷ'.repeat(80)}.ply` });
  assert.equal(download.contentDisposition('x'.repeat(300), 'mp4'), `attachment; filename="${'x'.repeat(251)}.mp4"`);
  assert.equal(download.contentDisposition(`${'a'.repeat(250)}. b`, 'ply'), `attachment; filename="${'a'.repeat(250)}.ply"`, 'no trailing dot after the cut');
});

test('a character at the byte limit is kept whole or left out, never split', () => {
  assert.deepEqual(parse(download.contentDisposition(`${'x'.repeat(247)}🌿`, 'ply')), { ascii: `${'x'.repeat(247)}_.ply`, name: `${'x'.repeat(247)}🌿.ply` });
  assert.equal(download.contentDisposition(`${'x'.repeat(248)}🌿`, 'ply'), `attachment; filename="${'x'.repeat(248)}.ply"`);
  assert.deepEqual(parse(download.contentDisposition('🌿'.repeat(80), 'ply')), { ascii: 'spatial-capture.ply', name: `${'🌿'.repeat(62)}.ply` });
  // A family emoji is one character of five code points; q with an acute accent is one of two.
  assert.equal(download.contentDisposition(`${'x'.repeat(240)}👨‍👩‍👧`, 'ply'), `attachment; filename="${'x'.repeat(240)}.ply"`);
  assert.equal(download.contentDisposition(`${'x'.repeat(249)}q\u0301`, 'ply'), `attachment; filename="${'x'.repeat(249)}.ply"`);
});

test('every header is well formed and names a safe file', () => {
  const names = ['Garden <wall>', 'Café crème', '東京タワー', 'invoice‮gpj.exe', 'a"b\\c', '100% done', 'lone\uDC00', '\u0000', 'Ünïcödé — “quotes”',
    'a＂; filename=＂evil', 'CÓN', '…hidden', '¨Garden¨', 'Garden\r\nwalk', '\u0958'.repeat(80), 'Ⅷ'.repeat(80), '🌿'.repeat(80), 'x'.repeat(300)];
  for (const input of names) {
    for (const extension of ['ply', 'mp4']) {
      const { ascii, name } = parse(download.contentDisposition(input, extension));
      assertSafe(ascii, extension, input);
      assertSafe(name, extension, input);
    }
  }
});

test('every character that compatibility folding changes still gives safe names', () => {
  for (let code = 0; code <= 0x10ffff; code++) {
    const character = String.fromCodePoint(code);
    if (character.normalize('NFKD') === character) continue;
    for (const input of [character, `a${character}`, `${character}a`, character.repeat(80)]) {
      const { ascii, name } = parse(download.contentDisposition(input, 'ply'));
      assertSafe(ascii, 'ply', input);
      assertSafe(name, 'ply', input);
    }
  }
});
