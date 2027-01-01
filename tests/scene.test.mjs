import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

let scene;
before(async () => {
  const result = await build({ entryPoints: ['lib/scene.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral' });
  scene = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
});

/** A response whose body yields `chunks`, then ends or (with `fail`) errors like a dropped connection. */
function respond(chunks, { headers = {}, status = 200, fail = null } = {}) {
  const body = new ReadableStream({
    async pull(controller) {
      await new Promise(resolve => setImmediate(resolve));
      if (chunks.length) controller.enqueue(new Uint8Array(chunks.shift()));
      else if (fail) controller.error(fail);
      else controller.close();
    },
  });
  return new Response(body, { status, headers });
}
async function drain(stream) {
  const reader = stream.getReader();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read(); // never rejects: Spark's worker would hang on an error
    if (done) return bytes;
    bytes += value.byteLength;
  }
}

test('the scene is streamed to Spark with byte progress, its length and a file name for the decoder (H1)', async () => {
  const progress = [];
  let init;
  const fetcher = async (url, options) => { init = options; return respond([[1, 2, 3], [4, 5], [6]], { headers: { 'content-length': '6', 'x-splat-format': 'spz' } }); };
  const signal = new AbortController().signal;
  const opened = await scene.openScene('/api/captures/c/scene?v=1', signal, (...p) => progress.push(p), fetcher);
  assert.equal(init.signal, signal, 'the fetch is abortable');
  assert.deepEqual([opened.streamLength, opened.fileName], [6, 'scene.spz']);
  assert.equal(await drain(opened.stream), 6);
  assert.deepEqual(progress, [[3, 6, false], [5, 6, false], [6, 6, false], [6, 6, true]]);
  assert.equal(opened.download.failure, null);

  // Without the header the URL's extension names the format; an encoded body has no usable length.
  const ply = await scene.openScene('/api/captures/c/result.ply', signal, () => {}, async () => respond([[1]], { headers: { 'content-length': '1', 'content-encoding': 'gzip' } }));
  assert.deepEqual([ply.streamLength, ply.fileName], [undefined, 'scene.ply']);
  const sample = await scene.openScene('https://sparkjs.dev/assets/splats/butterfly.SPZ', signal, () => {}, async () => respond([]));
  assert.equal(sample.fileName, 'scene.spz');
});

test('a broken download ends the stream cleanly and is recorded, so it is never mistaken for a bad file (C1, H1)', async () => {
  const signal = new AbortController().signal;
  const dropped = await scene.openScene('/s.spz', signal, () => {}, async () => respond([[1, 2]], { headers: { 'content-length': '9' }, fail: new TypeError('network error') }));
  assert.equal(await drain(dropped.stream), 2);
  assert.match(String(dropped.download.failure), /network error/);

  const short = await scene.openScene('/s.spz', signal, () => {}, async () => respond([[1, 2]], { headers: { 'content-length': '9' } }));
  assert.equal(await drain(short.stream), 2);
  assert.match(String(short.download.failure), /ended at 2 of 9 bytes/);

  // More bytes than announced (a proxy lied): progress drops the total instead of passing 100%.
  const progress = [];
  const long = await scene.openScene('/s.spz', signal, (...p) => progress.push(p), async () => respond([[1, 2], [3, 4]], { headers: { 'content-length': '3' } }));
  await drain(long.stream);
  assert.deepEqual(progress.slice(0, 2), [[2, 3, false], [4, 0, false]]);

  for (const status of [404, 503]) {
    await assert.rejects(scene.openScene('/s.spz', signal, () => {}, async () => respond([], { status })), error => error instanceof scene.DownloadError && error.message === `HTTP ${status}`);
  }
  await assert.rejects(scene.openScene('/s.spz', signal, () => {}, async () => { throw new TypeError('offline'); }), scene.DownloadError);
});

test('a cross-origin body the browser decoded loads whole, though it is shorter than its Content-Length (S17)', async () => {
  // sparkjs.dev gzips the sample and sends the compressed size as Content-Length. A cross-origin page reads the
  // decoded body and sees the length but not the Content-Encoding, which CORS hides. An SPZ is already gzip
  // inside, so gzip again comes out larger: 4026852 bytes sent for 4025604 decoded.
  const spz = randomBytes(64 * 1024);
  const sent = gzipSync(spz).length;
  assert.ok(sent > spz.length);
  const crossOrigin = () => Object.defineProperty(
    respond([spz.subarray(0, 40000), spz.subarray(40000)], { headers: { 'content-length': String(sent), 'content-type': 'application/octet-stream' } }),
    'type', { value: 'cors' },
  );
  const progress = [];
  const opened = await scene.openScene('https://sparkjs.dev/assets/splats/butterfly.spz', new AbortController().signal, (...p) => progress.push(p), crossOrigin);
  assert.equal(await drain(opened.stream), spz.length);
  assert.equal(opened.download.failure, null, 'the whole body arrived');
  // The length counts other bytes than the stream yields, so progress shows real bytes with no total.
  assert.equal(opened.streamLength, undefined);
  assert.deepEqual(progress, [[40000, 0, false], [spz.length, 0, false], [spz.length, 0, true]]);
});

test('aborting (unmount, new scene) stops the download mid-body (H1)', async () => {
  const controller = new AbortController();
  // A real fetch-like body that errors once the request's signal aborts, as browsers do.
  const fetcher = async (url, { signal }) => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array([1, 2, 3])); signal.addEventListener('abort', () => c.error(signal.reason)); },
  }), { headers: { 'content-length': '100' } });
  const opened = await scene.openScene('/s.spz', controller.signal, () => {}, fetcher);
  const reader = opened.stream.getReader();
  assert.equal((await reader.read()).value.byteLength, 3);
  const next = reader.read();
  controller.abort();
  assert.equal((await next).done, true, 'the stream ends rather than erroring into Spark');
  assert.equal(opened.download.failure.name, 'AbortError');
  const early = new AbortController(); early.abort();
  await assert.rejects(scene.openScene('/s.spz', early.signal, () => {}, (url, init) => fetch('http://127.0.0.1:9/', init)), scene.DownloadError);
});

test('an SPZ that downloads whole but will not decode falls back to the PLY once; a broken download does not (C1)', () => {
  const spz = '/api/captures/c/scene?v=1', ply = '/api/captures/c/result.ply';
  const bad = new Error('invalid SPZ');
  assert.equal(scene.sceneOutcome({ failure: null, decodeError: null, url: spz, fallbackUrl: ply }), 'show');
  assert.equal(scene.sceneOutcome({ failure: null, decodeError: bad, url: spz, fallbackUrl: ply }), 'fallback');
  assert.equal(scene.sceneOutcome({ failure: null, decodeError: bad, url: ply, fallbackUrl: ply }), 'decode-error', 'the PLY failing too ends it');
  assert.equal(scene.sceneOutcome({ failure: null, decodeError: bad, url: spz }), 'decode-error', 'no PLY to fall back to');
  assert.equal(scene.sceneOutcome({ failure: new TypeError('network'), decodeError: bad, url: spz, fallbackUrl: ply }), 'download-error', 'a connection problem, not a bad file');
  assert.equal(scene.sceneOutcome({ failure: new TypeError('network'), decodeError: null, url: spz, fallbackUrl: ply }), 'download-error', 'never show a partial scene');
});

test('a failed attempt is aborted on its own before the PLY fallback; unmount still aborts every attempt (round 3, item 1)', async () => {
  const outer = new AbortController();
  // A fetch-like body that errors when its request's signal aborts, as browsers do.
  const fetcher = async (url, { signal }) => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(4)); signal.addEventListener('abort', () => c.error(signal.reason)); },
  }), { headers: { 'content-length': '1000', 'x-splat-format': url.endsWith('.ply') ? 'ply' : 'spz' } });
  const spzAttempt = scene.attemptController(outer.signal);
  const spz = await scene.openScene('/scene?v=1', spzAttempt.signal, () => {}, fetcher);
  const spzReader = spz.stream.getReader(); // Spark holds this lock; the viewer cannot cancel the stream itself
  await spzReader.read();
  const pending = spzReader.read();
  spzAttempt.abort();                        // what the viewer does when the SPZ will not decode
  assert.equal((await pending).done, true, "the SPZ's connection is closed");
  assert.equal(outer.signal.aborted, false, 'the scene effect itself carries on');

  const plyAttempt = scene.attemptController(outer.signal);
  const ply = await scene.openScene('/result.ply', plyAttempt.signal, () => {}, fetcher);
  assert.equal(plyAttempt.signal.aborted, false, 'the fallback starts with a live signal');
  const plyReader = ply.stream.getReader();
  await plyReader.read();
  const next = plyReader.read();
  outer.abort(new DOMException('unmounted', 'AbortError'));
  assert.equal((await next).done, true, 'unmount stops the fallback download too');
  assert.equal(plyAttempt.signal.reason.message, 'unmounted');
  assert.equal(scene.attemptController(outer.signal).signal.aborted, true, 'an attempt started after unmount is born aborted');
});

test('a failure is described by where it came from, not by its message (round 3, item 4)', () => {
  const download = scene.describeFailure(new scene.DownloadError('HTTP 503'), true);
  assert.deepEqual([download.retry, /could not be downloaded/.test(download.error)], [true, true]);
  const engine = scene.describeFailure(new scene.EngineError('Error creating context'), true);
  assert.deepEqual([engine.retry, /WebGL2/.test(engine.error)], [false, true]);
  // A decoder message that mentions WebGL is still a decode failure.
  assert.match(scene.describeFailure(new Error('WebGL texture too large for this SPZ'), true).error, /Neither the compressed copy \(SPZ\) nor the full-detail file \(PLY\)/);
  assert.match(scene.describeFailure(new Error('bad file'), false).error, /could not be decoded/);
});

test('progress text names what is downloading, in real megabytes, and speaks in quarters (S12, ADR-0005)', () => {
  const mb = 1024 * 1024;
  const at = (phase, loaded, total = 0, received = false) => scene.progressText(phase, { loaded, total, received });
  assert.equal(scene.megabytes(1.25 * mb), '1.3 MB');
  // A plain load reads as before S12.
  assert.deepEqual(at('scene', 0), { text: 'Opening your scene…', spoken: 'Opening your scene' });
  assert.deepEqual(at('scene', 2 * mb, 8 * mb), { text: 'Downloading · 2.0 MB of 8.0 MB', spoken: 'Downloading your scene, 25%' });
  assert.deepEqual(at('scene', 3 * mb), { text: 'Downloading · 3.0 MB', spoken: 'Downloading your scene' });
  assert.deepEqual(at('scene', 8 * mb, 8 * mb, true), { text: 'Preparing your scene…', spoken: 'Preparing your scene' });
  // The coarse LOD is a first look, never presented as the scene itself.
  assert.deepEqual(at('coarse', 0), { text: 'Opening your scene…', spoken: 'Opening your scene' });
  assert.deepEqual(at('coarse', 0.4 * mb, 0.8 * mb), { text: 'Downloading a first look · 0.4 MB of 0.8 MB', spoken: 'Downloading a first look, 50%' });
  assert.equal(at('coarse', 0.8 * mb, 0.8 * mb, true).text, 'Preparing a first look…');
  // Behind it, the full scene is labelled as full detail with its own byte counts.
  assert.deepEqual(at('detail', 0), { text: 'Loading full detail…', spoken: 'Loading full detail' });
  assert.deepEqual(at('detail', 1.5 * mb, 5 * mb), { text: 'Loading full detail… 1.5 MB of 5.0 MB', spoken: 'Loading full detail, 25%' });
  assert.equal(at('detail', 4.99 * mb, 5 * mb).spoken, 'Loading full detail, 75%'); // quarters round down, never ahead
  assert.deepEqual(at('detail', 2 * mb), { text: 'Loading full detail… 2.0 MB', spoken: 'Loading full detail' });
  assert.deepEqual(at('detail', 5 * mb, 5 * mb, true), { text: 'Preparing full detail…', spoken: 'Preparing full detail' });
});

test('the coarse LOD has no fallback of its own: any failure leaves the full scene to load (S12)', () => {
  // SplatViewer passes no fallbackUrl for the LOD, so an undecodable LOD is a decode error, not a PLY fallback...
  assert.equal(scene.sceneOutcome({ failure: null, decodeError: new Error('bad'), url: '/s/t/scene?lod=0', fallbackUrl: undefined }), 'decode-error');
  // ...and a broken LOD download is a download error; the viewer answers both by loading the full scene.
  assert.equal(scene.sceneOutcome({ failure: new Error('reset'), decodeError: null, url: '/s/t/scene?lod=0', fallbackUrl: undefined }), 'download-error');
});
