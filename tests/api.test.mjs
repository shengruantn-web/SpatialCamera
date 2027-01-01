import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { applyMigrations, migrate, readMigrations } from '../db/migrate.mjs';
import { plyHeader, splatPly } from './fixtures/splat-ply.mjs';

let mf;
const token = 'isolated-test-worker-token-not-for-production';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const owner = 'test-owner@example.invalid';
const manifest = () => ({ name: 'Integration fixture', images: Array.from({ length: 12 }, (_, i) => ({ name: `frame-${i}.png`, bytes: png.length, mime: 'image/png' })) });
async function request(path, method = 'GET', data, headers = {}) {
  return mf.dispatchFetch(`http://localhost/api/${path}`, { method, headers: { 'oai-authenticated-user-email': owner, ...(Buffer.isBuffer(data) ? { 'content-length': String(data.length) } : {}), ...headers }, body: data && (Buffer.isBuffer(data) ? data : JSON.stringify(data)) });
}
async function worker(path, method, data, lease) {
  return request(`worker/${path}`, method, data, { authorization: `Bearer ${token}`, ...(lease ? { 'x-job-lease': lease } : {}) });
}
// Mirrors worker/index.ts: fetch → handleApi, scheduled (Cron Trigger) → handleScheduled.
let script;
const newMiniflare = () => new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: '2026-01-01', d1Databases: ['DB'], r2Buckets: ['BUCKET'], bindings: { WORKER_TOKEN: token } }));
before(async () => {
  const result = await build({ stdin: { contents: `import {handleApi, handleScheduled, collectAttemptGarbage} from "./worker/api.ts";
    // Test-only fault injection: "x-test-r2-put" makes BUCKET.put fail like a transient R2 error.
    const failingPut = bucket => new Proxy(bucket, { get: (target, key) => key === 'put' ? async () => { throw new Error('R2 unavailable'); } : target[key].bind(target) });
    // Test-only: one garbage collection run that counts every D1 and R2 call it makes (each is a
    // subrequest), with R2 list failing under captures whose id starts with "gc-broken".
    const counting = (env, ops) => {
      const count = fn => (...args) => { ops.count++; return fn(...args); };
      const statement = stmt => ({ bind: (...args) => statement(stmt.bind(...args)), first: count((...args) => stmt.first(...args)), all: count(() => stmt.all()), run: count(() => stmt.run()) });
      return { ...env,
        DB: { prepare: sql => statement(env.DB.prepare(sql)), batch: count(statements => env.DB.batch(statements)) },
        BUCKET: {
          list: count(async options => { if (options?.prefix?.startsWith('gc-broken')) throw new Error('R2 list unavailable'); return env.BUCKET.list(options); }),
          delete: count(keys => env.BUCKET.delete(keys)),
        } };
    };
    const gcRun = async env => { const ops = { count: 0 }; const cleaned = await collectAttemptGarbage(counting(env, ops)); return Response.json({ cleaned, ops: ops.count }); };
    export default {fetch(request, env, ctx) {
      if (new URL(request.url).pathname === '/__test/gc') return gcRun(env);
      return handleApi(request, request.headers.has('x-test-r2-put') ? { ...env, BUCKET: failingPut(env.BUCKET) } : env, ctx);
    }, scheduled(controller, env, ctx) { ctx.waitUntil(handleScheduled(env)); }}`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  script = result.outputFiles[0].text;
  mf = newMiniflare();
  // The API never creates tables; the schema comes only from drizzle/ migrations.
  await applyMigrations(await mf.getD1Database('DB'));
});
after(async () => { await mf?.dispose(); });

test('authentication, validation, resumable uploads, worker lease, export and ownership', async () => {
  assert.equal((await mf.dispatchFetch('http://localhost/api/captures')).status, 401);
  assert.equal((await request('captures', 'POST', manifest(), { origin: 'https://evil.invalid' })).status, 403);
  assert.equal((await request('captures', 'POST', { ...manifest(), images: [] })).status, 400);
  assert.equal((await request('captures', 'POST', { ...manifest(), images: manifest().images.map(i => ({ ...i, bytes: 30_000_000 })) })).status, 400);
  const created = await request('captures', 'POST', manifest());
  assert.equal(created.status, 201);
  const capture = await created.json();
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 409);
  assert.equal((await request(`captures/${capture.id}`, 'GET', null, { 'oai-authenticated-user-email': 'other@example.invalid' })).status, 404);
  assert.equal((await request(`captures/${capture.id}/images/${capture.images[0].id}`, 'PUT', Buffer.alloc(png.length))).status, 400);
  for (const image of capture.images) assert.equal((await request(`captures/${capture.id}/images/${image.id}`, 'PUT', png)).status, 200);
  // Re-uploading a file is safe and does not increase uploaded_count.
  assert.equal((await request(`captures/${capture.id}/images/${capture.images[0].id}`, 'PUT', png)).status, 200);
  const detail = await (await request(`captures/${capture.id}`)).json();
  assert.equal(detail.capture.uploaded_count, 12);
  assert.equal(detail.images.filter(i => i.uploaded).length, 12);
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  assert.equal((await request(`captures/${capture.id}/images/${capture.images[0].id}`, 'PUT', png)).status, 409);
  assert.equal((await request('worker/claim', 'POST', {})).status, 401);
  const claims = await Promise.all([worker('claim', 'POST', {}), worker('claim', 'POST', {})]);
  const claimed = await Promise.all(claims.map(c => c.json()));
  assert.equal(claimed.filter(c => c.job).length, 1);
  const job = claimed.find(c => c.job).job;
  assert.equal(job.id, capture.id);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'training' }, 'wrong-lease')).status, 409);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'exporting' }, job.lease)).status, 400);
  assert.equal((await worker(`${job.id}/images/${job.images[0].id}`, 'GET', null, job.lease)).status, 200);
  for (const status of ['training', 'exporting']) assert.equal((await worker(`${job.id}/status`, 'PATCH', { status }, job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/result`, 'PUT', Buffer.from('not a splat'), job.lease)).status, 400);
  const ply = splatPly();
  assert.equal((await worker(`${job.id}/result`, 'PUT', ply, job.lease)).status, 200);
  const complete = await (await request(`captures/${job.id}`)).json();
  assert.equal(complete.capture.status, 'ready');
  assert.equal('lease' in complete.capture, false);
  const result = await request(`captures/${job.id}/result.ply?download`);
  assert.equal(result.status, 200);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), ply);
  assert.equal((await request(`captures/${job.id}/result.ply`, 'GET', null, { 'oai-authenticated-user-email': 'other@example.invalid' })).status, 404);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'failed' }, job.lease)).status, 409);
});

test('stalled jobs become retryable failures without inventing results', async () => {
  const db = await mf.getD1Database('DB');
  await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,lease) VALUES (?,?,?,'training',?,?,12,'expired')").bind('stalled', owner, 'Stalled test', Date.now(), Date.now() - 700000).run();
  const response = await request('captures/stalled');
  const { capture } = await response.json();
  assert.equal(capture.status, 'failed');
  assert.match(capture.error, /stopped responding/);
  assert.equal((await request('captures/stalled/result.ply')).status, 409);
});

// ---- S2: API integrity + hot path -------------------------------------------------------------
const splat = splatPly;
const settle = () => new Promise(resolve => setTimeout(resolve, 400));
async function uploadedCapture(options = {}) {
  const capture = await (await request('captures', 'POST', { ...manifest(), ...options })).json();
  for (const image of capture.images) assert.equal((await request(`captures/${capture.id}/images/${image.id}`, 'PUT', png)).status, 200);
  return capture;
}
async function claim(expectedId) {
  const { job } = await (await worker('claim', 'POST', {})).json();
  assert.equal(job?.id, expectedId);
  return job;
}
async function queuedAndClaimed() {
  const capture = await uploadedCapture();
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  return { capture, job: await claim(capture.id) };
}
async function toExporting(job) {
  for (const status of ['training', 'exporting']) assert.equal((await worker(`${job.id}/status`, 'PATCH', { status }, job.lease)).status, 200);
}
/** A request body the test feeds by hand, so a request can be held open across other API calls. */
function heldRequest(path, headers, length, method = 'PUT') {
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const response = mf.dispatchFetch(`http://localhost/api/${path}`, { method, headers: { 'content-length': String(length), ...headers }, body, duplex: 'half' });
  return { response, send: bytes => controller.enqueue(new Uint8Array(bytes)), end: () => controller.close(), abort: () => controller.error(new Error('connection reset')) };
}
const listKeys = async prefix => (await (await mf.getR2Bucket('BUCKET')).list({ prefix })).objects.map(o => o.key);

test('a stale attempt cannot overwrite the result published by a newer lease', async () => {
  const { capture, job: first } = await queuedAndClaimed();
  await toExporting(first);
  // Attempt A passes its lease check and starts streaming its PLY…
  const stale = splat(111);
  const a = heldRequest(`worker/${capture.id}/result`, { authorization: `Bearer ${token}`, 'x-job-lease': first.lease }, stale.length);
  a.send(stale.subarray(0, stale.length - 10));
  await settle();
  // …then stalls past the lease TTL, is swept by the cron, and the owner resubmits.
  const db = await mf.getD1Database('DB');
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, capture.id).run();
  await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
  assert.equal((await (await request(`captures/${capture.id}`)).json()).capture.status, 'failed');
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  // Attempt B claims, finishes and publishes.
  const second = await claim(capture.id);
  assert.notEqual(second.lease, first.lease);
  await toExporting(second);
  const winner = splat(222);
  assert.equal((await worker(`${capture.id}/result`, 'PUT', winner, second.lease)).status, 200);
  // A finally completes its upload: it must lose and leave no object behind.
  a.send(stale.subarray(stale.length - 10));
  a.end();
  assert.equal((await a.response).status, 409);
  const published = await request(`captures/${capture.id}/result.ply`);
  assert.equal(published.status, 200);
  assert.deepEqual(Buffer.from(await published.arrayBuffer()), winner);
  const keys = await listKeys(`${capture.id}/`);
  assert.equal(keys.filter(k => k.endsWith('.ply')).length, 1);
  assert.match(keys.find(k => k.endsWith('.ply')), new RegExp(`^${capture.id}/attempts/[0-9a-f]{32}/result\\.[0-9a-f-]{36}\\.ply$`));
  assert.equal(keys.some(k => k.includes(first.lease) || k.includes(second.lease)), false, 'raw leases never appear in object keys');
});

test('a repeated result PUT from the publishing lease is idempotent', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const result = splat(1);
  // Concurrent duplicates from one attempt (a retry racing the original) both succeed.
  const responses = await Promise.all([worker(`${job.id}/result`, 'PUT', result, job.lease), worker(`${job.id}/result`, 'PUT', result, job.lease)]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  const before = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.equal(before.status, 'ready');
  // A later retry (e.g. the first response was lost) is acknowledged without rewriting anything.
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(999), job.lease)).status, 200);
  const after = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.deepEqual(after, before);
  assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/result.ply`)).arrayBuffer()), result);
  // Any other lease is still rejected, and ready rows hold no lease (I1).
  assert.equal((await worker(`${job.id}/result`, 'PUT', result, 'some-other-lease')).status, 409);
  assert.equal((await worker(`${job.id}/result`, 'PUT', result)).status, 409);
  const row = await (await mf.getD1Database('DB')).prepare('SELECT lease FROM captures WHERE id=?').bind(capture.id).first();
  assert.equal(row.lease, null);
});

test('an image PUT that lands after submit is rejected and cannot change the frozen inputs', async () => {
  const capture = await uploadedCapture();
  const target = capture.images[0];
  // Same size and a valid PNG signature, different bytes.
  const altered = Buffer.from(png); altered[altered.length - 1] ^= 0xff;
  const late = heldRequest(`captures/${capture.id}/images/${target.id}`, { 'oai-authenticated-user-email': owner }, altered.length);
  late.send(altered.subarray(0, 10));
  await settle();
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  late.send(altered.subarray(10));
  late.end();
  assert.equal((await late.response).status, 409);
  const job = await claim(capture.id);
  const served = await worker(`${job.id}/images/${target.id}`, 'GET', null, job.lease);
  assert.equal(served.status, 200);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
  assert.equal((await listKeys(`${capture.id}/uploads/${target.id}/`)).length, 1, 'the rejected upload is deleted');
  // A plain PUT after submit is rejected too.
  assert.equal((await request(`captures/${capture.id}/images/${target.id}`, 'PUT', altered)).status, 409);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'failed', error: 'test cleanup' }, job.lease)).status, 200);
});

test('re-uploading a photo before submit replaces it and keeps one object per image', async () => {
  const capture = await uploadedCapture();
  const target = capture.images[1];
  assert.equal((await request(`captures/${capture.id}/images/${target.id}`, 'PUT', png)).status, 200);
  assert.equal((await listKeys(`${capture.id}/uploads/${target.id}/`)).length, 1);
  const detail = await (await request(`captures/${capture.id}`)).json();
  assert.equal(detail.capture.uploaded_count, 12);
  assert.equal((await request(`captures/${capture.id}/images/${target.id}`)).status, 200);
});

test('requests never run DDL; the schema comes from migrations, which upgrade legacy databases', async () => {
  const fresh = newMiniflare();
  try {
    const response = await fresh.dispatchFetch('http://localhost/api/captures', { headers: { 'oai-authenticated-user-email': owner } });
    assert.equal(response.status, 500);
    const db = await fresh.getD1Database('DB');
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('captures','images','worker_health')").first()).n, 0);

    // A database created by the old runtime DDL, holding a finished legacy capture, a fully uploaded
    // capture not yet submitted, and a worker-reported failure that kept its lease (pre-S2 behaviour).
    await db.batch([
      db.prepare("CREATE TABLE captures (id TEXT PRIMARY KEY,owner TEXT NOT NULL,name TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'uploading',created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,image_count INTEGER NOT NULL,error TEXT,lease TEXT,result_bytes INTEGER)"),
      db.prepare("CREATE TABLE images (id TEXT PRIMARY KEY,capture_id TEXT NOT NULL,name TEXT NOT NULL,bytes INTEGER NOT NULL,mime TEXT NOT NULL,uploaded INTEGER NOT NULL DEFAULT 0)"),
      db.prepare("CREATE TABLE worker_health (id TEXT PRIMARY KEY,last_seen INTEGER NOT NULL)"),
      db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,result_bytes) VALUES ('legacy',?,'Legacy','ready',1,1,1,?)").bind(owner, splat(7).length),
      db.prepare("INSERT INTO images (id,capture_id,name,bytes,mime,uploaded) VALUES ('img','legacy','a.png',?,'image/png',1)").bind(png.length),
      db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count) VALUES ('legacy-up',?,'Uploaded','uploading',2,2,2)").bind(owner),
      db.prepare("INSERT INTO images (id,capture_id,name,bytes,mime,uploaded) VALUES ('up-0','legacy-up','a.png',?,'image/png',1),('up-1','legacy-up','b.png',?,'image/png',1)").bind(png.length, png.length),
      db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,error,lease) VALUES ('legacy-failed',?,'Failed','failed',3,3,1,'COLMAP failed','old-lease')").bind(owner),
    ]);
    const bucket = await fresh.getR2Bucket('BUCKET');
    await bucket.put('legacy/result.ply', splat(7));
    await bucket.put('legacy/images/img', png);
    assert.deepEqual(await applyMigrations(db), ['0001_api_integrity_hot_path.sql', '0002_spz_result.sql', '0003_attempt_keys_gc.sql', '0004_share_links.sql' /* S8 */, '0005_video_source.sql' /* S10 */, '0006_preview_tier.sql' /* S11 */, '0007_lod_tier.sql' /* S12 */, '0008_stage_checkpoints.sql' /* S13 */, '0009_owner_dispatch.sql' /* S24 */, '0010_registered_photos.sql' /* S27 */]);
    assert.deepEqual(await applyMigrations(db), []);
    const indexes = (await db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").all()).results.map(r => r.name).sort();
    assert.deepEqual(indexes, ['captures_gc_pending_idx', 'captures_owner_created_idx', 'captures_status_created_idx', 'captures_status_updated_idx', 'images_capture_uploaded_idx', 'shares_capture_created_idx', 'shares_token_hash_idx' /* S8 */]);
    // Migrations are schema-only: no data is backfilled, so legacy rows keep NULL result_key and a 0 counter.
    const raw = await db.prepare("SELECT result_key,uploaded_count,spz_bytes,spz_key,gc_pending FROM captures WHERE id='legacy'").first();
    assert.deepEqual({ ...raw }, { result_key: null, uploaded_count: 0, spz_bytes: null, spz_key: null, gc_pending: 0 });
    // S10: legacy captures read as photo captures through the column default, not an UPDATE.
    const source = await db.prepare("SELECT source_kind,video_key,video_upload_id,video_uploaded,keep_video FROM captures WHERE id='legacy'").first();
    assert.deepEqual({ ...source }, { source_kind: 'photos', video_key: null, video_upload_id: null, video_uploaded: 0, keep_video: 0 });
    // S11: legacy captures have no preview.
    const preview = await db.prepare("SELECT previewing_at,preview_key,preview_bytes FROM captures WHERE id='legacy'").first();
    assert.deepEqual({ ...preview }, { previewing_at: null, preview_key: null, preview_bytes: null });
    // S12: nor a coarse LOD.
    const lod = await db.prepare("SELECT lod_key,lod_bytes FROM captures WHERE id='legacy'").first();
    assert.deepEqual({ ...lod }, { lod_key: null, lod_bytes: null });
    // S13: legacy captures have no alignment checkpoint.
    const checkpoint = await db.prepare("SELECT checkpoint_key,checkpoint_bytes,checkpoint_backend,checkpoint_version,checkpoint_inputs FROM captures WHERE id='legacy'").first();
    assert.deepEqual({ ...checkpoint }, { checkpoint_key: null, checkpoint_bytes: null, checkpoint_backend: null, checkpoint_version: null, checkpoint_inputs: null });
    const get = (path, method = 'GET') => fresh.dispatchFetch(`http://localhost/api/${path}`, { method, headers: { 'oai-authenticated-user-email': owner } });
    const detail = await (await get('captures/legacy')).json();
    assert.equal(detail.capture.uploaded_count, 1, 'past uploading, uploaded_count reads as image_count');
    // A ready row with no result_key resolves to the legacy key.
    assert.deepEqual(Buffer.from(await (await get('captures/legacy/result.ply')).arrayBuffer()), splat(7));
    // The viewer's scene URL serves that PLY too (S18a: revalidated on every use, like every owner scene).
    const scene = await get('captures/legacy/scene?v=null');
    assert.deepEqual([scene.headers.get('x-splat-format'), scene.headers.get('cache-control')], ['ply', 'private, no-cache']);
    assert.deepEqual(Buffer.from(await scene.arrayBuffer()), splat(7));
    assert.deepEqual(Buffer.from(await (await get('captures/legacy/images/img')).arrayBuffer()), png);
    // A legacy uploading capture with a stale 0 counter still submits: submit counts uploaded images itself.
    assert.equal((await get('captures/legacy-up/submit', 'POST')).status, 200);
    const submitted = (await (await get('captures/legacy-up')).json()).capture;
    assert.deepEqual([submitted.status, submitted.uploaded_count], ['queued', 2]);
    // The sweep (cron) clears the lease a pre-S2 worker-reported failure kept (I1).
    assert.equal((await db.prepare("SELECT lease FROM captures WHERE id='legacy-failed'").first()).lease, 'old-lease');
    await (await fresh.getWorker()).scheduled({ cron: '*/5 * * * *' });
    const repaired = await db.prepare("SELECT status,lease,error FROM captures WHERE id='legacy-failed'").first();
    assert.deepEqual({ ...repaired }, { status: 'failed', lease: null, error: 'COLMAP failed' });
  } finally {
    await fresh.dispose();
  }
});

test('the scheduled sweep fails stale jobs and leaves live ones alone; polling does not sweep', async () => {
  const db = await mf.getD1Database('DB');
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,lease) VALUES ('sweep-stale',?,'Stale','exporting',?,?,12,'stale-lease')").bind('nobody@example.invalid', now, now - 11 * 60_000),
    db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,lease) VALUES ('sweep-live',?,'Live','training',?,?,12,'live-lease')").bind('nobody@example.invalid', now, now - 60_000),
  ]);
  // Another owner's polling must not touch these rows any more.
  assert.equal((await request('captures')).status, 200);
  assert.equal((await request('health')).status, 200);
  assert.equal((await db.prepare("SELECT status FROM captures WHERE id='sweep-stale'").first()).status, 'exporting');
  await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
  const stale = await db.prepare("SELECT status,lease,failed_at,error FROM captures WHERE id='sweep-stale'").first();
  assert.equal(stale.status, 'failed');
  assert.equal(stale.lease, null);
  assert.ok(stale.failed_at >= now);
  assert.match(stale.error, /stopped responding/);
  const live = await db.prepare("SELECT status,lease,failed_at FROM captures WHERE id='sweep-live'").first();
  assert.deepEqual({ ...live }, { status: 'training', lease: 'live-lease', failed_at: null });
});

test('stage timestamps and the alignment ratio are recorded per attempt', async () => {
  const started = Date.now();
  const { capture, job } = await queuedAndClaimed();
  const path = `${job.id}/status`;
  assert.equal((await worker(path, 'PATCH', { status: 'training', metrics: { alignment_ratio: 1.5 } }, job.lease)).status, 400);
  assert.equal((await worker(path, 'PATCH', { status: 'training', metrics: { alignment_ratio: '0.9' } }, job.lease)).status, 400);
  assert.equal((await worker(path, 'PATCH', { status: 'training', metrics: 'fast' }, job.lease)).status, 400);
  assert.equal((await worker(path, 'PATCH', { status: 'aligning' }, job.lease)).status, 200);
  assert.equal((await worker(path, 'PATCH', { status: 'training', metrics: { alignment_ratio: 0.85, future_metric: 3 } }, job.lease)).status, 200);
  // A heartbeat neither moves training_at nor clears the ratio.
  const mid = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.equal((await worker(path, 'PATCH', { status: 'training' }, job.lease)).status, 200);
  const afterHeartbeat = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.equal(afterHeartbeat.training_at, mid.training_at);
  assert.equal(afterHeartbeat.alignment_ratio, 0.85);
  assert.equal((await worker(path, 'PATCH', { status: 'exporting' }, job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(), job.lease)).status, 200);
  const done = (await (await request(`captures/${capture.id}`)).json()).capture;
  const order = ['queued_at', 'aligning_at', 'training_at', 'exporting_at', 'ready_at'];
  for (const field of order) assert.ok(done[field] >= started, `${field} set`);
  for (let i = 1; i < order.length; i++) assert.ok(done[order[i]] >= done[order[i - 1]], `${order[i]} after ${order[i - 1]}`);
  assert.equal(done.failed_at, null);
  assert.equal(done.alignment_ratio, 0.85);
  for (const hidden of ['lease', 'result_key', 'owner']) assert.equal(hidden in done, false);
  const listed = (await (await request('captures')).json()).captures.find(c => c.id === capture.id);
  assert.equal(listed.ready_at, done.ready_at);

  // A failed attempt records failed_at and clears its lease; resubmitting resets the attempt's metrics.
  const retry = await queuedAndClaimed();
  assert.equal((await worker(`${retry.job.id}/status`, 'PATCH', { status: 'failed', error: 'Too few frames registered', metrics: { alignment_ratio: 0.2 } }, retry.job.lease)).status, 200);
  const failed = await (await mf.getD1Database('DB')).prepare('SELECT status,lease,failed_at,alignment_ratio FROM captures WHERE id=?').bind(retry.capture.id).first();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.lease, null);
  assert.ok(failed.failed_at >= started);
  assert.equal(failed.alignment_ratio, 0.2);
  assert.equal((await request(`captures/${retry.capture.id}/submit`, 'POST')).status, 200);
  const requeued = (await (await request(`captures/${retry.capture.id}`)).json()).capture;
  assert.equal(requeued.status, 'queued');
  assert.deepEqual([requeued.aligning_at, requeued.failed_at, requeued.alignment_ratio], [null, null, null]);
  assert.ok(requeued.queued_at >= failed.failed_at);
  const again = await claim(retry.capture.id);
  assert.equal((await worker(`${again.id}/status`, 'PATCH', { status: 'failed' }, again.lease)).status, 200);
});

test('an interrupted result upload leaves the job retryable, and the retry publishes', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const result = splat(5);
  // The connection drops mid-body. (A short body never reaches the worker: the client refuses to send it.)
  const cut = heldRequest(`worker/${job.id}/result`, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease }, result.length);
  cut.send(result.subarray(0, 64));
  await settle();
  cut.abort();
  const outcome = await cut.response.catch(error => error);
  // If a response gets back to the client, it must be retryable (503), never a final 4xx.
  if (outcome instanceof Response) assert.equal(outcome.status, 503);
  await settle();
  assert.equal((await (await request(`captures/${capture.id}`)).json()).capture.status, 'exporting');
  assert.deepEqual(await listKeys(`${capture.id}/attempts/`), []);
  // A storage failure is reported as a retryable 503 (400 would make the worker give up).
  assert.equal((await request(`worker/${job.id}/result`, 'PUT', result, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease, 'x-test-r2-put': '1' })).status, 503);
  assert.equal((await (await request(`captures/${capture.id}`)).json()).capture.status, 'exporting');
  assert.equal((await worker(`${job.id}/result`, 'PUT', result, job.lease)).status, 200);
  assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/result.ply`)).arrayBuffer()), result);
});

test('a storage failure on image upload is a retryable 503 and leaves the image pending', async () => {
  const capture = await (await request('captures', 'POST', manifest())).json();
  const image = capture.images[0];
  assert.equal((await request(`captures/${capture.id}/images/${image.id}`, 'PUT', png, { 'x-test-r2-put': '1' })).status, 503);
  const detail = await (await request(`captures/${capture.id}`)).json();
  assert.equal(detail.capture.uploaded_count, 0);
  assert.equal((await request(`captures/${capture.id}/images/${image.id}`, 'PUT', png)).status, 200);
});

test('a legacy uploading capture heals its counter on the next image upload', async () => {
  const capture = await uploadedCapture();
  const db = await mf.getD1Database('DB');
  // As left by pre-S2 code: images uploaded, counter never maintained.
  await db.prepare('UPDATE captures SET uploaded_count=0 WHERE id=?').bind(capture.id).run();
  assert.equal((await (await request(`captures/${capture.id}`)).json()).capture.uploaded_count, 0);
  assert.equal((await request(`captures/${capture.id}/images/${capture.images[0].id}`, 'PUT', png)).status, 200);
  assert.equal((await (await request(`captures/${capture.id}`)).json()).capture.uploaded_count, 12);
});

test('a delayed heartbeat never moves updated_at backwards', async () => {
  const { capture, job } = await queuedAndClaimed();
  const db = await mf.getD1Database('DB');
  const updatedAt = async () => (await db.prepare('SELECT updated_at FROM captures WHERE id=?').bind(capture.id).first()).updated_at;
  // The heartbeat's timestamp is taken once its body has arrived, not when the request started.
  const body = Buffer.from(JSON.stringify({ status: 'aligning' }));
  const slow = heldRequest(`worker/${job.id}/status`, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease }, body.length, 'PATCH');
  slow.send(body.subarray(0, 5));
  await settle();
  const bodyDone = Date.now();
  slow.send(body.subarray(5));
  slow.end();
  assert.equal((await slow.response).status, 200);
  assert.ok(await updatedAt() >= bodyDone, 'updated_at reflects when the heartbeat was applied');
  // A heartbeat applied with an older clock than the stored value leaves it alone (MAX in SQL).
  const ahead = Date.now() + 5 * 60_000;
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(ahead, capture.id).run();
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'aligning' }, job.lease)).status, 200);
  assert.equal(await updatedAt(), ahead);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'training' }, job.lease)).status, 200);
  assert.equal(await updatedAt(), ahead);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'failed', error: 'test cleanup' }, job.lease)).status, 200);
});

test('a result upload whose lease expired mid-upload cannot publish, even before any sweep', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const result = splat(42);
  const upload = heldRequest(`worker/${job.id}/result`, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease }, result.length);
  upload.send(result.subarray(0, result.length - 10));
  await settle();
  // No heartbeat for > 10 min while the body was in flight; no cron or claim has swept it.
  const db = await mf.getD1Database('DB');
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, capture.id).run();
  upload.send(result.subarray(result.length - 10));
  upload.end();
  assert.equal((await upload.response).status, 409);
  const row = await db.prepare('SELECT status,lease,result_key,ready_at FROM captures WHERE id=?').bind(capture.id).first();
  assert.deepEqual({ ...row }, { status: 'failed', lease: null, result_key: null, ready_at: null });
  assert.deepEqual(await listKeys(`${capture.id}/attempts/`), [], 'the unpublished object is deleted');
  assert.equal((await request(`captures/${capture.id}/result.ply`)).status, 409);
});

test('a result upload kept fresh by heartbeats publishes with its completion time', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const result = splat(43);
  const upload = heldRequest(`worker/${job.id}/result`, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease }, result.length);
  upload.send(result.subarray(0, 20));
  await settle();
  // The lease ages, but a heartbeat during the upload renews it.
  const db = await mf.getD1Database('DB');
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 9 * 60_000, capture.id).run();
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'exporting' }, job.lease)).status, 200);
  const beforeEnd = Date.now();
  upload.send(result.subarray(20));
  upload.end();
  assert.equal((await upload.response).status, 200);
  const done = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.equal(done.status, 'ready');
  assert.ok(done.ready_at >= beforeEnd && done.updated_at >= done.ready_at);
});

test('the migration runner records schema that is already present and refuses a partial one', async () => {
  const migrations = await readMigrations();
  const run = async (db, statements) => { for (const s of statements) await db.prepare(s).run(); };
  const fresh = newMiniflare();
  try {
    // Both migrations run by hand (e.g. `wrangler d1 execute --file`), so no d1_migrations rows.
    const db = await fresh.getD1Database('DB');
    for (const m of migrations) await run(db, m.statements);
    assert.deepEqual(await migrate(db), { applied: [], adopted: migrations.map(m => m.name) });
    assert.deepEqual(await migrate(db), { applied: [], adopted: [] });
    const ledger = (await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all()).results.map(r => r.name);
    assert.deepEqual(ledger, migrations.map(m => m.name));
  } finally {
    await fresh.dispose();
  }
  const partial = newMiniflare();
  try {
    // 0000 complete, and only the first statement of 0001.
    const db = await partial.getD1Database('DB');
    await run(db, migrations[0].statements);
    await run(db, migrations[1].statements.slice(0, 1));
    await assert.rejects(migrate(db), error =>
      /0001_api_integrity_hot_path\.sql is partially applied/.test(error.message) &&
      /Already present: column captures\.uploaded_count/.test(error.message) &&
      /Missing: column captures\.result_key/.test(error.message));
    // 0000 was adopted before the failure; nothing of 0001 was recorded.
    const ledger = (await db.prepare('SELECT name FROM d1_migrations').all()).results.map(r => r.name);
    assert.deepEqual(ledger, [migrations[0].name]);
  } finally {
    await partial.dispose();
  }
});

test('the sweep clears leases left on failed rows and leaves active leases alone', async () => {
  const db = await mf.getD1Database('DB');
  const now = Date.now();
  await db.batch([
    db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,error,lease) VALUES ('kept-lease',?,'Kept','failed',?,?,12,'Reconstruction failed.','pre-s2-lease')").bind('nobody@example.invalid', now, now),
    db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,lease) VALUES ('live-lease',?,'Live','exporting',?,?,12,'live')").bind('nobody@example.invalid', now, now),
  ]);
  await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
  const rows = (await db.prepare("SELECT id,status,lease,error FROM captures WHERE id IN ('kept-lease','live-lease') ORDER BY id").all()).results;
  assert.deepEqual(rows.map(r => ({ ...r })), [
    { id: 'kept-lease', status: 'failed', lease: null, error: 'Reconstruction failed.' },
    { id: 'live-lease', status: 'exporting', lease: 'live', error: null },
  ]);
  await db.prepare("DELETE FROM captures WHERE id IN ('kept-lease','live-lease')").run();
});

// ---- S5: SPZ delivery -------------------------------------------------------------------------
const SH_DIMS = [0, 3, 8, 15];
/** A gzip SPZ whose 16-byte header is real and whose payload (pseudo-random) has the size it implies. */
function spzFixture(points = 2000, { version = 3, shDegree = 1, magic = 0x5053474e, flags = 0, seed = 1, declared = points, patch } = {}) {
  const raw = Buffer.alloc(16 + points * (9 + 1 + 3 + 3 + (version >= 3 ? 4 : 3) + SH_DIMS[shDegree] * 3));
  raw.writeUInt32LE(magic, 0); raw.writeUInt32LE(version, 4); raw.writeUInt32LE(declared, 8);
  raw[12] = shDegree; raw[13] = 12; raw[14] = flags;
  let state = seed;
  for (let i = 16; i < raw.length; i++) { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; raw[i] = state >>> 24; }
  patch?.(raw);
  return gzipSync(raw);
}
const MAX_SPZ_BYTES = 48 * 1024 * 1024;

test('an attempt publishes its SPZ with its PLY; the viewer gets the SPZ, the archive stays the PLY', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const spz = spzFixture();
  assert.ok(spz.length > 16384, 'larger than the inspected prefix, so the header is read from a cut gzip stream');
  assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spz, job.lease)).status, 200);
  // Stored, not published: the capture is still exporting and nothing is served.
  const pending = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.deepEqual([pending.status, pending.spz_bytes], ['exporting', null]);
  assert.equal((await request(`captures/${capture.id}/scene`)).status, 409);
  const ply = splat(3);
  assert.equal((await worker(`${job.id}/result`, 'PUT', ply, job.lease)).status, 200);
  const ready = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.deepEqual([ready.status, ready.result_bytes, ready.spz_bytes], ['ready', ply.length, spz.length]);
  const keys = await listKeys(`${capture.id}/attempts/`);
  assert.equal(keys.length, 2);
  assert.deepEqual(keys.map(k => k.replace(/^.*\./, '')).sort(), ['ply', 'spz']);
  assert.equal(new Set(keys.map(k => k.replace(/\/[^/]+$/, ''))).size, 1, 'both formats live under one attempt');

  const scene = await request(`captures/${capture.id}/scene?v=${ready.ready_at}`);
  assert.equal(scene.status, 200);
  assert.equal(scene.headers.get('content-type'), 'application/x-spz');
  assert.equal(scene.headers.get('x-splat-format'), 'spz');
  // S18a (F8): never `immutable`. The browser may keep the bytes but must revalidate, so the owner check
  // runs before every reuse; an unchanged scene answers 304 with no body.
  assert.equal(scene.headers.get('cache-control'), 'private, no-cache');
  const etag = scene.headers.get('etag');
  assert.match(etag ?? '', /^"[^"]+"$/);
  assert.equal(scene.headers.get('content-length'), String(spz.length));
  assert.equal(scene.headers.get('content-encoding'), null, 'SPZ bytes are gzip data, never a transfer encoding');
  assert.equal(scene.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await scene.arrayBuffer()), spz);
  for (const query of ['', '?v=1', `?v=${ready.ready_at + 1}`]) {
    const other = await request(`captures/${capture.id}/scene${query}`);
    assert.deepEqual([other.headers.get('cache-control'), other.headers.get('etag')], ['private, no-cache', etag], query);
    await other.arrayBuffer();
  }
  const revalidated = await request(`captures/${capture.id}/scene?v=${ready.ready_at}`, 'GET', null, { 'if-none-match': etag });
  assert.deepEqual([revalidated.status, revalidated.headers.get('cache-control'), revalidated.headers.get('etag')], [304, 'private, no-cache', etag]);
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0);
  const changed = await request(`captures/${capture.id}/scene?v=${ready.ready_at}`, 'GET', null, { 'if-none-match': '"stale"' });
  assert.deepEqual(Buffer.from(await changed.arrayBuffer()), spz, 'a different ETag gets the bytes');
  // The revalidation runs the owner check: another account, holding the same ETag, gets a 404.
  assert.equal((await request(`captures/${capture.id}/scene?v=${ready.ready_at}`, 'GET', null, { 'oai-authenticated-user-email': 'other@example.invalid', 'if-none-match': etag })).status, 404);
  // The full-precision PLY stays available as the archive download.
  const archive = await request(`captures/${capture.id}/result.ply?download`);
  assert.equal(archive.headers.get('content-disposition'), 'attachment; filename="Integration fixture.ply"');
  assert.deepEqual(Buffer.from(await archive.arrayBuffer()), ply);
  assert.equal((await request(`captures/${capture.id}/scene`, 'GET', null, { 'oai-authenticated-user-email': 'other@example.invalid' })).status, 404);

  // Repeats from the publishing attempt are acknowledged and rewrite nothing (published bytes are immutable).
  assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spzFixture(2000, { seed: 9 }), job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(4), job.lease)).status, 200);
  assert.deepEqual((await (await request(`captures/${capture.id}`)).json()).capture, ready);
  assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/scene`)).arrayBuffer()), spz);
  // Another lease still gets 409, and its attempt cleanup never touches the published objects.
  assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spz, 'some-other-lease')).status, 409);
  assert.deepEqual((await listKeys(`${capture.id}/attempts/`)).sort(), keys.sort());
});

test('a PLY-only worker still publishes, and the viewer then gets the PLY', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const ply = splat(6);
  assert.equal((await worker(`${job.id}/result`, 'PUT', ply, job.lease)).status, 200);
  const ready = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.deepEqual([ready.status, ready.spz_bytes], ['ready', null]);
  const scene = await request(`captures/${capture.id}/scene?v=${ready.ready_at}`);
  assert.equal(scene.headers.get('content-type'), 'application/octet-stream');
  assert.equal(scene.headers.get('x-splat-format'), 'ply');
  assert.equal(scene.headers.get('cache-control'), 'private, no-cache');
  assert.deepEqual(Buffer.from(await scene.arrayBuffer()), ply);
});

test('an invalid or oversized SPZ is rejected before storage and the PLY still publishes', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const gzipOf = bytes => gzipSync(Buffer.from(bytes));
  const invalid = {
    'not gzip': splat(1),
    'wrong magic': spzFixture(50, { magic: 0x12345678 }),
    'zstd-era version': spzFixture(50, { version: 4 }),
    'unknown flags': spzFixture(50, { flags: 2 }),
    'SH degree 4': spzFixture(50, { shDegree: 0, patch: raw => { raw[12] = 4; } }),
    'reserved byte set': spzFixture(50, { patch: raw => { raw[15] = 1; } }),
    'count larger than the payload': spzFixture(50, { declared: 5_000_000 }),
    'zero points': spzFixture(50, { declared: 0 }),
    'header cut short': gzipOf([0x4e, 0x47, 0x53, 0x50, 3, 0, 0, 0]),
    'corrupt deflate': Buffer.concat([spzFixture(50).subarray(0, 10), Buffer.alloc(200, 0xff)]),
  };
  for (const [name, body] of Object.entries(invalid)) {
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', body, job.lease)).status, 400, name);
  }
  // Refused on its declared length, before any of it is read or stored. The server may answer 413 and
  // close while the client is still sending, which fetch reports as ECONNRESET; both are a refusal.
  const oversized = await worker(`${job.id}/result.spz`, 'PUT', Buffer.alloc(MAX_SPZ_BYTES + 1), job.lease)
    .then(response => response.status, error => error?.cause?.code ?? error?.code ?? String(error));
  assert.ok([413, 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(oversized), `oversized SPZ refused (got ${oversized})`);
  assert.deepEqual(await listKeys(`${capture.id}/attempts/`), [], 'nothing was stored');
  // The worker falls back to PLY-only delivery after a rejected SPZ.
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(8), job.lease)).status, 200);
  const ready = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.deepEqual([ready.status, ready.spz_bytes], ['ready', null]);
  assert.equal((await request(`captures/${capture.id}/scene`)).headers.get('x-splat-format'), 'ply');
});

test("a stale attempt's SPZ is never published, and is deleted once the attempt is seen to be superseded", async () => {
  const { capture, job: first } = await queuedAndClaimed();
  await toExporting(first);
  assert.equal((await worker(`${capture.id}/result.spz`, 'PUT', spzFixture(), first.lease)).status, 200);
  // A stalls before its PLY, is swept, and the owner resubmits; B claims and publishes a PLY only.
  const db = await mf.getD1Database('DB');
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, capture.id).run();
  await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  const second = await claim(capture.id);
  await toExporting(second);
  const winner = splat(222);
  assert.equal((await worker(`${capture.id}/result`, 'PUT', winner, second.lease)).status, 200);
  const ready = (await (await request(`captures/${capture.id}`)).json()).capture;
  assert.deepEqual([ready.status, ready.spz_bytes], ['ready', null], "A's SPZ is not B's");
  const scene = await request(`captures/${capture.id}/scene?v=${ready.ready_at}`);
  assert.equal(scene.headers.get('x-splat-format'), 'ply');
  assert.deepEqual(Buffer.from(await scene.arrayBuffer()), winner);
  // B's publish already removed A's orphaned SPZ (C3); A's late SPZ and PLY are refused and leave nothing.
  assert.deepEqual((await listKeys(`${capture.id}/attempts/`)).filter(k => k.endsWith('.spz')), []);
  assert.equal((await worker(`${capture.id}/result.spz`, 'PUT', spzFixture(), first.lease)).status, 409);
  assert.equal((await worker(`${capture.id}/result`, 'PUT', splat(111), first.lease)).status, 409);
  const keys = await listKeys(`${capture.id}/attempts/`);
  assert.equal(keys.length, 1);
  assert.match(keys[0], /\/result\.[0-9a-f-]{36}\.ply$/);
  assert.deepEqual((await (await request(`captures/${capture.id}`)).json()).capture, ready);
});

test('an SPZ upload whose lease lapses mid-upload is deleted, and a lost publish deletes both formats', async () => {
  const db = await mf.getD1Database('DB');
  const age = id => db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, id).run();
  // 1. The lease lapses (no sweep yet) while the SPZ body is in flight.
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    const spz = spzFixture();
    const upload = heldRequest(`worker/${job.id}/result.spz`, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease }, spz.length);
    upload.send(spz.subarray(0, spz.length - 10));
    await settle();
    await age(capture.id);
    upload.send(spz.subarray(spz.length - 10));
    upload.end();
    assert.equal((await upload.response).status, 409);
    assert.deepEqual(await listKeys(`${capture.id}/attempts/`), []);
    assert.equal((await (await request(`captures/${capture.id}`)).json()).capture.status, 'failed');
  }
  // 2. The SPZ landed, then the lease lapses while the publishing PLY is in flight.
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spzFixture(), job.lease)).status, 200);
    const ply = splat(9);
    const upload = heldRequest(`worker/${job.id}/result`, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease }, ply.length);
    upload.send(ply.subarray(0, ply.length - 10));
    await settle();
    await age(capture.id);
    upload.send(ply.subarray(ply.length - 10));
    upload.end();
    assert.equal((await upload.response).status, 409);
    const row = await db.prepare('SELECT status,result_key,spz_bytes FROM captures WHERE id=?').bind(capture.id).first();
    assert.deepEqual({ ...row }, { status: 'failed', result_key: null, spz_bytes: null });
    assert.deepEqual(await listKeys(`${capture.id}/attempts/`), [], 'both unpublished objects are deleted');
  }
});

// ---- S5 review fixes: C1 full SPZ validation, C2 immutable published SPZ, C3 attempt garbage --------
const workerAuth = lease => ({ authorization: `Bearer ${token}`, 'x-job-lease': lease });
test('an SPZ is inflated in full: truncated, short, long, padded or corrupt streams are rejected (C1)', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const good = spzFixture();
  const crc = Buffer.from(good); crc[crc.length - 6] ^= 0xff;
  // A header for 200k points (5.8 MB inflated) in front of 100 MB of zeros: it compresses to ~100 KB, so
  // its header and compressed size agree, and only counting the inflated bytes catches it.
  const bomb = Buffer.alloc(16 + 200_000 * 29 + 100 * 1024 * 1024);
  bomb.writeUInt32LE(0x5053474e, 0); bomb.writeUInt32LE(3, 4); bomb.writeUInt32LE(200_000, 8); bomb[12] = 1; bomb[13] = 12;
  const invalid = {
    // Each of these has a valid header that agrees with its compressed size, so header-only checks passed it.
    'truncated gzip stream': good.subarray(0, good.length - 200),
    'gzip cut before its trailer': good.subarray(0, good.length - 4),
    'data shorter than the declared count': spzFixture(2000, { declared: 2010 }),
    'data longer than the declared count': spzFixture(2000, { declared: 1990 }),
    'bytes after the gzip member': Buffer.concat([good, Buffer.alloc(16)]),
    'a second gzip member': Buffer.concat([good, gzipSync(Buffer.from('more'))]),
    'bad CRC': crc,
    'decompresses far past its header (zip-bomb cap)': gzipSync(bomb, { level: 1 }),
  };
  for (const [name, body] of Object.entries(invalid)) {
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', body, job.lease)).status, 400, name);
  }
  assert.deepEqual(await listKeys(`${capture.id}/attempts/`), [], 'nothing rejected is stored');
  const row = await (await mf.getD1Database('DB')).prepare('SELECT spz_key,spz_bytes FROM captures WHERE id=?').bind(capture.id).first();
  assert.deepEqual({ ...row }, { spz_key: null, spz_bytes: null }, 'nothing rejected is recorded');
  // The exact stream is accepted, and a body cut by the network is still a retryable 503, not a 400.
  const cut = heldRequest(`worker/${job.id}/result.spz`, workerAuth(job.lease), good.length);
  cut.send(good.subarray(0, 20000));
  await settle();
  cut.abort();
  const outcome = await cut.response.catch(error => error);
  if (outcome instanceof Response) assert.equal(outcome.status, 503);
  assert.equal((await worker(`${job.id}/result.spz`, 'PUT', good, job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(2), job.lease)).status, 200);
  const scene = await request(`captures/${capture.id}/scene`);
  assert.equal(scene.headers.get('x-splat-format'), 'spz');
  assert.deepEqual(Buffer.from(await scene.arrayBuffer()), good);
});

test('an SPZ PUT still in flight when its attempt publishes can never change the published scene (C2)', async () => {
  const db = await mf.getD1Database('DB');
  // 1. Two SPZ PUTs before publishing: the later one is recorded and the earlier object deleted.
  //    Then a third (a retry whose response was lost, with different bytes) is mid-body when the PLY publishes.
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spzFixture(1500, { seed: 3 }), job.lease)).status, 200);
    const published = spzFixture(2000, { seed: 4 });
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', published, job.lease)).status, 200);
    assert.equal((await listKeys(`${capture.id}/attempts/`)).length, 1, 'the replaced SPZ is deleted');
    const late = spzFixture(3000, { seed: 5 });
    const upload = heldRequest(`worker/${job.id}/result.spz`, workerAuth(job.lease), late.length);
    upload.send(late.subarray(0, late.length - 10));
    await settle();
    const ply = splat(12);
    assert.equal((await worker(`${job.id}/result`, 'PUT', ply, job.lease)).status, 200);
    const ready = (await (await request(`captures/${capture.id}`)).json()).capture;
    assert.deepEqual([ready.status, ready.spz_bytes], ['ready', published.length]);
    const before = await listKeys(`${capture.id}/attempts/`);
    upload.send(late.subarray(late.length - 10));
    upload.end();
    assert.equal((await upload.response).status, 200, 'same attempt, already published: acknowledged, nothing changes');
    assert.deepEqual((await (await request(`captures/${capture.id}`)).json()).capture, ready);
    const scene = await request(`captures/${capture.id}/scene?v=${ready.ready_at}`);
    assert.equal(scene.headers.get('cache-control'), 'private, no-cache');
    assert.deepEqual(Buffer.from(await scene.arrayBuffer()), published, 'the versioned URL still serves the published bytes');
    assert.deepEqual((await listKeys(`${capture.id}/attempts/`)).sort(), before.sort(), "the late PUT's object is deleted");
    const row = await db.prepare('SELECT spz_key,result_key FROM captures WHERE id=?').bind(capture.id).first();
    assert.deepEqual([row.result_key, row.spz_key].sort(), before.sort());
  }
  // 2. No SPZ yet: one is mid-body when a PLY-only publish lands. The scene stays the PLY.
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    const late = spzFixture();
    const upload = heldRequest(`worker/${job.id}/result.spz`, workerAuth(job.lease), late.length);
    upload.send(late.subarray(0, late.length - 10));
    await settle();
    const ply = splat(13);
    assert.equal((await worker(`${job.id}/result`, 'PUT', ply, job.lease)).status, 200);
    upload.send(late.subarray(late.length - 10));
    upload.end();
    assert.equal((await upload.response).status, 200);
    const ready = (await (await request(`captures/${capture.id}`)).json()).capture;
    assert.equal(ready.spz_bytes, null);
    const scene = await request(`captures/${capture.id}/scene?v=${ready.ready_at}`);
    assert.equal(scene.headers.get('x-splat-format'), 'ply');
    assert.deepEqual(Buffer.from(await scene.arrayBuffer()), ply);
    const keys = await listKeys(`${capture.id}/attempts/`);
    assert.equal(keys.length, 1);
    assert.match(keys[0], /\.ply$/);
  }
  // 3. A duplicate PLY PUT from the publishing attempt cannot rewrite the published PLY either.
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    const duplicate = splat(15);
    const upload = heldRequest(`worker/${job.id}/result`, workerAuth(job.lease), duplicate.length);
    upload.send(duplicate.subarray(0, duplicate.length - 10));
    await settle();
    const winner = splat(14);
    assert.equal((await worker(`${job.id}/result`, 'PUT', winner, job.lease)).status, 200);
    upload.send(duplicate.subarray(duplicate.length - 10));
    upload.end();
    assert.equal((await upload.response).status, 200);
    assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/result.ply`)).arrayBuffer()), winner);
    assert.equal((await listKeys(`${capture.id}/attempts/`)).length, 1);
  }
});

test('attempt garbage is collected on publish and by the cron, never the published objects (C3)', async () => {
  const db = await mf.getD1Database('DB');
  const bucket = await mf.getR2Bucket('BUCKET');
  const gc = id => db.prepare('SELECT status,gc_pending FROM captures WHERE id=?').bind(id).first();
  // Earlier tests leave other terminal captures marked; each run collects ten, so run until all are done.
  const cron = async () => { for (let run = 0; run < 6; run++) await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' }); };
  // 1. The worker dies after uploading its SPZ, before its PLY: the cron expires it and removes the SPZ.
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spzFixture(), job.lease)).status, 200);
    assert.deepEqual({ ...(await gc(capture.id)) }, { status: 'exporting', gc_pending: 1 });
    await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, capture.id).run();
    await cron();
    assert.deepEqual({ ...(await gc(capture.id)) }, { status: 'failed', gc_pending: 0 });
    assert.deepEqual(await listKeys(`${capture.id}/attempts/`), [], 'the orphaned SPZ is gone');
  }
  // 2. A ready capture with leftovers of other attempts (e.g. a publish-time cleanup that failed):
  //    the cron removes them and keeps exactly the published PLY and SPZ.
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    const spz = spzFixture();
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spz, job.lease)).status, 200);
    assert.equal((await worker(`${job.id}/result`, 'PUT', splat(21), job.lease)).status, 200);
    assert.deepEqual({ ...(await gc(capture.id)) }, { status: 'ready', gc_pending: 0 }, 'publish cleaned up at once');
    const published = (await listKeys(`${capture.id}/attempts/`)).sort();
    assert.equal(published.length, 2);
    const strays = [`${capture.id}/attempts/${'a'.repeat(32)}/result.spz`, `${capture.id}/attempts/${'b'.repeat(32)}/result.x.ply`];
    for (const key of strays) await bucket.put(key, 'stray');
    await db.prepare('UPDATE captures SET gc_pending=1 WHERE id=?').bind(capture.id).run();
    await cron();
    assert.deepEqual((await listKeys(`${capture.id}/attempts/`)).sort(), published);
    assert.equal((await gc(capture.id)).gc_pending, 0);
    const ready = (await (await request(`captures/${capture.id}`)).json()).capture;
    assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/scene?v=${ready.ready_at}`)).arrayBuffer()), spz);
  }
  // 3. A failed capture: objects stored before it failed go; one stored after (a newer attempt that
  //    may already be running) is left alone.
  {
    const id = 'gc-failed';
    const failedAt = Date.now() - 60_000;
    await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,gc_pending) VALUES (?,?,'GC','failed',?,?,12,1)").bind(id, owner, failedAt, failedAt).run();
    await bucket.put(`${id}/attempts/${'c'.repeat(32)}/result.n.spz`, 'newer');
    await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() + 60_000, id).run();
    await bucket.put(`${id}/attempts/${'d'.repeat(32)}/result.n.spz`, 'even newer');
    await cron();
    assert.deepEqual(await listKeys(`${id}/attempts/`), [], 'both predate the (moved) failure time');
    await db.prepare('UPDATE captures SET updated_at=?,gc_pending=1 WHERE id=?').bind(Date.now() - 60_000, id).run();
    await bucket.put(`${id}/attempts/${'e'.repeat(32)}/result.n.spz`, 'after the failure');
    await cron();
    assert.deepEqual(await listKeys(`${id}/attempts/`), [`${id}/attempts/${'e'.repeat(32)}/result.n.spz`]);
    await db.prepare('DELETE FROM captures WHERE id=?').bind(id).run();
  }
});

// ---- Round 3: garbage collection that rotates and stays within a subrequest budget ----------------
const GC_SUBREQUESTS_PER_RUN = 40;
const GC_MAX_FAILURES = 5;
const gcRun = async () => (await mf.dispatchFetch('http://localhost/__test/gc')).json();
/** A failed capture whose objects under attempts/ all predate its failure, so all of them are garbage. */
async function failedWithStrays(id, count, updatedAt) {
  const db = await mf.getD1Database('DB');
  const bucket = await mf.getR2Bucket('BUCKET');
  await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,gc_pending) VALUES (?,?,'GC','failed',?,?,12,1)").bind(id, owner, updatedAt, updatedAt).run();
  for (let i = 0; i < count; i += 50) {
    await Promise.all(Array.from({ length: Math.min(50, count - i) }, (_, j) => bucket.put(`${id}/attempts/${String(i + j).padStart(32, '0')}/result.x.ply`, 'stray')));
  }
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() + 60_000, id).run();
}

test('a capture whose collection keeps failing sinks behind the others and is given up after a few tries (round 3, item 6)', async () => {
  const db = await mf.getD1Database('DB');
  // Only this test's captures are marked, so the order below is deterministic.
  await db.prepare('UPDATE captures SET gc_pending=0').run();
  // Eleven captures whose R2 listing always throws, all older than the healthy one, fill the first
  // run's batch of ten: before rotation, the healthy capture behind them was never reached.
  const broken = Array.from({ length: 11 }, (_, i) => `gc-broken-${String(i).padStart(2, '0')}`);
  for (const [i, id] of broken.entries()) {
    await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,gc_pending) VALUES (?,?,'GC','failed',?,?,12,1)").bind(id, owner, i, i).run();
  }
  await failedWithStrays('gc-healthy', 3, Date.now() - 60_000);
  const marks = async () => Object.fromEntries((await db.prepare("SELECT id,gc_pending FROM captures WHERE id LIKE 'gc-%' ORDER BY id").all()).results.map(r => [r.id, r.gc_pending]));

  const first = await gcRun();
  assert.equal(first.cleaned, 0);
  assert.equal((await marks())['gc-healthy'], 1, 'not reached in the first run');
  for (const id of broken.slice(0, 10)) assert.equal((await marks())[id], 2, `${id} failed once and moved back`);

  const second = await gcRun();
  assert.equal(second.cleaned, 1, 'the healthy capture is collected despite the failing ones');
  assert.equal((await marks())['gc-healthy'], 0);
  assert.deepEqual(await listKeys('gc-healthy/attempts/'), []);

  // The failing ones are retried until they have failed GC_MAX_FAILURES times, then no longer selected.
  let runs = 2;
  let last;
  do { last = await gcRun(); runs++; assert.ok(last.ops <= GC_SUBREQUESTS_PER_RUN, `run ${runs} made ${last.ops} calls`); } while (last.ops > 1 && runs < 20);
  assert.equal(last.ops, 1, 'a run with nothing selectable makes only its query');
  const final = await marks();
  for (const id of broken) assert.equal(final[id], GC_MAX_FAILURES + 1, `${id} stays marked (truthy) after giving up`);
  await db.prepare("DELETE FROM captures WHERE id LIKE 'gc-broken-%' OR id='gc-healthy'").run();
});

test('one collection run stays within its subrequest budget and the next run carries on (round 3, item 5)', async () => {
  const db = await mf.getD1Database('DB');
  await db.prepare('UPDATE captures SET gc_pending=0').run();
  // 5 captures x 250 objects: 3 pages each, 8 calls each, 41 calls in all: one more than a run allows.
  const ids = Array.from({ length: 5 }, (_, i) => `gc-bulk-${i}`);
  for (const [i, id] of ids.entries()) await failedWithStrays(id, 250, Date.now() - 60_000 + i);
  const remaining = async () => (await Promise.all(ids.map(id => listKeys(`${id}/attempts/`)))).reduce((n, keys) => n + keys.length, 0);
  assert.equal(await remaining(), 1250);

  const first = await gcRun();
  assert.ok(first.ops <= GC_SUBREQUESTS_PER_RUN, `the first run made ${first.ops} calls`);
  assert.equal(first.cleaned, 4);
  const marked = (await db.prepare("SELECT id FROM captures WHERE id LIKE 'gc-bulk-%' AND gc_pending>0").all()).results.map(r => r.id);
  assert.deepEqual(marked, ['gc-bulk-4'], 'the capture the budget ran out on stays marked');
  const left = await remaining();
  assert.ok(left > 0 && left < 250, `partly collected: ${left} objects left`);

  const second = await gcRun();
  assert.ok(second.ops <= GC_SUBREQUESTS_PER_RUN);
  assert.equal(second.cleaned, 1);
  assert.equal(await remaining(), 0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM captures WHERE id LIKE 'gc-bulk-%' AND gc_pending>0").first()).n, 0);
  await db.prepare("DELETE FROM captures WHERE id LIKE 'gc-bulk-%'").run();
});

// ---- S11: fast preview tier (ADR-0008, spec §7.12) --------------------------------------------
async function previewClaimed() {
  const capture = await uploadedCapture();
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  const { job } = await (await worker('claim', 'POST', { preview: true })).json();
  assert.equal(job?.id, capture.id);
  assert.equal(job.status, 'previewing');
  return { capture, job };
}
const view = async id => (await (await request(`captures/${id}`)).json()).capture;
const previewKeys = async id => (await listKeys(`${id}/`)).filter(k => /\/preview\.[0-9a-f-]{36}\.spz$/.test(k));

test('a preview is stored while previewing, served to the owner only, and dropped when the scene publishes', async () => {
  const { capture, job } = await previewClaimed();
  const started = await view(capture.id);
  assert.equal(started.status, 'previewing');
  assert.ok(started.previewing_at > 0);
  assert.equal(started.aligning_at, null);
  assert.equal(started.preview_bytes, null);
  assert.equal((await request(`captures/${capture.id}/preview`)).status, 404, 'no preview yet');
  // Rename/delete wait while a worker holds the capture, previewing included.
  assert.equal((await request(`captures/${capture.id}`, 'DELETE')).status, 409);

  assert.equal((await worker(`${job.id}/preview.spz`, 'PUT', Buffer.from('not an spz at all'), job.lease)).status, 400);
  assert.equal((await worker(`${job.id}/preview.spz`, 'PUT', spzFixture(200), 'other-lease')).status, 409);
  const first = spzFixture(300, { seed: 1 });
  assert.equal((await worker(`${job.id}/preview.spz`, 'PUT', first, job.lease)).status, 200);
  const replacement = spzFixture(400, { seed: 2 });
  assert.equal((await worker(`${job.id}/preview.spz`, 'PUT', replacement, job.lease)).status, 200);
  assert.equal((await previewKeys(capture.id)).length, 1, 'a replaced preview is deleted');
  assert.equal((await view(capture.id)).preview_bytes, replacement.length);

  const served = await request(`captures/${capture.id}/preview?v=1`);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'application/x-spz');
  assert.equal(served.headers.get('x-splat-format'), 'spz');
  assert.equal(served.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), replacement);
  assert.equal((await request(`captures/${capture.id}/preview`, 'GET', null, { 'oai-authenticated-user-email': 'other@example.invalid' })).status, 404);

  // One step at a time: previewing → aligning (stamped), never straight to training.
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'training' }, job.lease)).status, 400);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'aligning' }, job.lease)).status, 200);
  const aligning = await view(capture.id);
  assert.ok(aligning.aligning_at >= aligning.previewing_at);
  assert.equal(aligning.preview_bytes, replacement.length, 'the preview stays visible while the full scene builds');
  assert.equal((await request(`captures/${capture.id}/preview`)).status, 200);
  assert.equal((await worker(`${job.id}/preview.spz`, 'PUT', spzFixture(200), job.lease)).status, 409, 'only while previewing');
  assert.equal((await view(capture.id)).status, 'aligning', 'a late preview does not end the attempt');
  assert.equal((await previewKeys(capture.id)).length, 1);

  await toExporting(job);
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(5), job.lease)).status, 200);
  const ready = await view(capture.id);
  assert.deepEqual([ready.status, ready.preview_bytes], ['ready', null]);
  assert.equal((await request(`captures/${capture.id}/preview`)).status, 404);
  await settle();
  assert.deepEqual(await previewKeys(capture.id), [], 'attempt GC removes the superseded preview');
  const row = await (await mf.getD1Database('DB')).prepare('SELECT preview_key FROM captures WHERE id=?').bind(capture.id).first();
  assert.equal(row.preview_key, null);
});

test('workers that do not ask for a preview start aligning and cannot store one', async () => {
  const { capture, job } = await queuedAndClaimed();
  assert.equal(job.status, 'aligning');
  const started = await view(capture.id);
  assert.deepEqual([started.status, started.previewing_at], ['aligning', null]);
  assert.equal((await worker(`${job.id}/preview.spz`, 'PUT', spzFixture(200), job.lease)).status, 409);
  assert.deepEqual(await previewKeys(capture.id), []);
  await toExporting(job);
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(6), job.lease)).status, 200);
});

test('a failed or expired previewing attempt drops its preview, and a retry starts clean', async () => {
  const db = await mf.getD1Database('DB');
  const { capture, job } = await previewClaimed();
  assert.equal((await worker(`${job.id}/preview.spz`, 'PUT', spzFixture(200), job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'failed', error: 'Out of memory.' }, job.lease)).status, 200);
  const failed = await view(capture.id);
  assert.deepEqual([failed.status, failed.preview_bytes], ['failed', null]);
  assert.equal((await request(`captures/${capture.id}/preview`)).status, 404);
  assert.equal((await db.prepare('SELECT preview_key FROM captures WHERE id=?').bind(capture.id).first()).preview_key, null);

  // The retry resets the stage times, previewing included, and may claim without a preview.
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  assert.equal((await view(capture.id)).previewing_at, null);
  const { job: second } = await (await worker('claim', 'POST', { preview: true })).json();
  assert.equal(second.id, capture.id);
  assert.equal((await worker(`${second.id}/preview.spz`, 'PUT', spzFixture(250), second.lease)).status, 200);
  // A previewing attempt that stops responding is swept like any other stage.
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, capture.id).run();
  await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
  await settle();
  const swept = await view(capture.id);
  assert.equal(swept.status, 'failed');
  assert.match(swept.error, /stopped responding/);
  assert.equal(swept.preview_bytes, null);
  assert.equal((await db.prepare('SELECT preview_key,lease FROM captures WHERE id=?').bind(capture.id).first()).preview_key, null);
  assert.equal((await worker(`${second.id}/preview.spz`, 'PUT', spzFixture(200), second.lease)).status, 409);
  await gcRun();
  assert.deepEqual(await previewKeys(capture.id), [], 'GC removes previews of failed attempts');
});

// ---- S12: progressive LOD (ADR-0007, spec §7.13) ---------------------------------------------------
const MAX_LOD_BYTES = 8 * 1024 * 1024;
const lodFixture = (points = 500, seed = 3) => spzFixture(points, { shDegree: 0, seed });
const lodKeys = async id => (await listKeys(`${id}/`)).filter(k => /\/lod\.[0-9a-f-]{36}\.spz$/.test(k));
const lodRow = async id => ({ ...(await (await mf.getD1Database('DB')).prepare('SELECT lod_key,lod_bytes FROM captures WHERE id=?').bind(id).first()) });

test('a coarse LOD is recorded while exporting, published with the PLY and served at ?lod=0', async () => {
  const { capture, job } = await queuedAndClaimed();
  // Only the exporting stage may send one; earlier it is refused without ending the attempt.
  assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', lodFixture(), job.lease)).status, 409);
  assert.equal((await view(capture.id)).status, 'aligning');
  await toExporting(job);
  assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', lodFixture(), 'other-lease')).status, 409);
  const invalid = {
    'not an SPZ': Buffer.from('not an spz at all'),
    'more than 50,000 splats': lodFixture(50_001),
    'data shorter than the declared count': spzFixture(500, { shDegree: 0, declared: 510 }),
  };
  for (const [name, body] of Object.entries(invalid)) {
    assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', body, job.lease)).status, 400, name);
  }
  const oversized = await worker(`${job.id}/result.lod.spz`, 'PUT', Buffer.alloc(MAX_LOD_BYTES + 1), job.lease)
    .then(response => response.status, error => error?.cause?.code ?? error?.code ?? String(error));
  assert.ok([413, 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(oversized), `oversized LOD refused (got ${oversized})`);
  assert.deepEqual(await listKeys(`${capture.id}/attempts/`), [], 'nothing rejected is stored');
  assert.equal((await view(capture.id)).status, 'exporting', 'a rejected LOD does not end the attempt');

  assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', lodFixture(50_000, 4), job.lease)).status, 200, 'exactly the cap is accepted');
  const lod = lodFixture(600, 5);
  assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', lod, job.lease)).status, 200);
  assert.equal((await lodKeys(capture.id)).length, 1, 'a replaced LOD is deleted');
  // Recorded, not published: nothing is visible or served before `ready`.
  assert.equal((await view(capture.id)).lod_bytes, null);
  assert.equal((await request(`captures/${capture.id}/scene?lod=0`)).status, 409);

  const spz = spzFixture();
  assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spz, job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/result`, 'PUT', splat(12), job.lease)).status, 200);
  const ready = await view(capture.id);
  assert.deepEqual([ready.status, ready.spz_bytes, ready.lod_bytes], ['ready', spz.length, lod.length]);
  const text = JSON.stringify(ready);
  assert.ok(!('lod_key' in ready) && !text.includes('attempts/') && !text.includes('.spz'), 'no R2 key is exposed');
  const keys = await listKeys(`${capture.id}/attempts/`);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys.map(k => k.replace(/\/[^/]+$/, ''))).size, 1, 'PLY, SPZ and LOD live under one attempt');

  const coarse = await request(`captures/${capture.id}/scene?lod=0&v=${ready.ready_at}`);
  assert.equal(coarse.status, 200);
  assert.equal(coarse.headers.get('content-type'), 'application/x-spz');
  assert.equal(coarse.headers.get('x-splat-format'), 'spz');
  assert.equal(coarse.headers.get('cache-control'), 'private, no-cache'); // S18a: revalidated, like the scene
  assert.equal(coarse.headers.get('content-length'), String(lod.length));
  assert.deepEqual(Buffer.from(await coarse.arrayBuffer()), lod);
  const unversioned = await request(`captures/${capture.id}/scene?lod=0`);
  assert.deepEqual([unversioned.headers.get('cache-control'), unversioned.headers.get('etag')], ['private, no-cache', coarse.headers.get('etag')]);
  assert.deepEqual(Buffer.from(await unversioned.arrayBuffer()), lod);
  assert.equal((await request(`captures/${capture.id}/scene?lod=1`)).status, 400);
  assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/scene?v=${ready.ready_at}`)).arrayBuffer()), spz, 'the full scene is unchanged');
  assert.equal((await request(`captures/${capture.id}/scene?lod=0`, 'GET', null, { 'oai-authenticated-user-email': 'other@example.invalid' })).status, 404);

  // A repeat from the publishing attempt is acknowledged and changes nothing.
  assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', lodFixture(700, 6), job.lease)).status, 200);
  assert.deepEqual(await view(capture.id), ready);
  // GC keeps the published LOD and removes another attempt's.
  const stray = `${capture.id}/attempts/${'f'.repeat(32)}/lod.00000000-0000-0000-0000-000000000000.spz`;
  await (await mf.getR2Bucket('BUCKET')).put(stray, 'stray');
  await (await mf.getD1Database('DB')).prepare('UPDATE captures SET gc_pending=1 WHERE id=?').bind(capture.id).run();
  for (let run = 0; run < 6; run++) await gcRun();
  assert.deepEqual((await listKeys(`${capture.id}/attempts/`)).sort(), keys.sort());
  assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/scene?lod=0`)).arrayBuffer()), lod);
});

test('without a LOD ?lod=0 is 404; a LOD publishes beside a PLY-only result', async () => {
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spzFixture(), job.lease)).status, 200);
    assert.equal((await worker(`${job.id}/result`, 'PUT', splat(13), job.lease)).status, 200);
    assert.equal((await view(capture.id)).lod_bytes, null);
    assert.equal((await request(`captures/${capture.id}/scene?lod=0`)).status, 404);
    assert.equal((await request(`captures/${capture.id}/scene`)).headers.get('x-splat-format'), 'spz');
  }
  {
    const { capture, job } = await queuedAndClaimed();
    await toExporting(job);
    const lod = lodFixture(400, 7);
    assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', lod, job.lease)).status, 200);
    const ply = splat(14);
    assert.equal((await worker(`${job.id}/result`, 'PUT', ply, job.lease)).status, 200);
    const ready = await view(capture.id);
    assert.deepEqual([ready.spz_bytes, ready.lod_bytes], [null, lod.length]);
    assert.deepEqual(Buffer.from(await (await request(`captures/${capture.id}/scene?lod=0`)).arrayBuffer()), lod);
    const scene = await request(`captures/${capture.id}/scene`);
    assert.equal(scene.headers.get('x-splat-format'), 'ply');
    assert.deepEqual(Buffer.from(await scene.arrayBuffer()), ply);
  }
});

test("failure, expiry and a new claim clear the LOD; GC deletes it; another attempt's LOD never publishes", async () => {
  const db = await mf.getD1Database('DB');
  const { capture, job: first } = await queuedAndClaimed();
  await toExporting(first);
  assert.equal((await worker(`${first.id}/result.lod.spz`, 'PUT', lodFixture(), first.lease)).status, 200);
  assert.equal((await worker(`${first.id}/status`, 'PATCH', { status: 'failed', error: 'Out of memory.' }, first.lease)).status, 200);
  assert.deepEqual(await lodRow(capture.id), { lod_key: null, lod_bytes: null });
  for (let run = 0; run < 6; run++) await gcRun();
  assert.deepEqual(await lodKeys(capture.id), [], "GC removes the failed attempt's LOD");

  // A second attempt records a LOD and stops responding: the sweep clears it.
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  const second = await claim(capture.id);
  await toExporting(second);
  assert.equal((await worker(`${second.id}/result.lod.spz`, 'PUT', lodFixture(), second.lease)).status, 200);
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, capture.id).run();
  await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
  await settle();
  assert.equal((await view(capture.id)).status, 'failed');
  assert.deepEqual(await lodRow(capture.id), { lod_key: null, lod_bytes: null });
  assert.equal((await worker(`${second.id}/result.lod.spz`, 'PUT', lodFixture(), second.lease)).status, 409, 'its late LOD is refused');

  // A third attempt publishes a PLY only. Even a LOD left on the row by another attempt (which claim,
  // failure and expiry rule out) is dropped by the publish rather than served.
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  const third = await claim(capture.id);
  assert.deepEqual(await lodRow(capture.id), { lod_key: null, lod_bytes: null });
  await toExporting(third);
  const foreign = `${capture.id}/attempts/${'9'.repeat(32)}/lod.x.spz`;
  await db.prepare('UPDATE captures SET lod_key=?,lod_bytes=10 WHERE id=?').bind(foreign, capture.id).run();
  assert.equal((await worker(`${third.id}/result`, 'PUT', splat(15), third.lease)).status, 200);
  assert.equal((await view(capture.id)).lod_bytes, null);
  assert.deepEqual(await lodRow(capture.id), { lod_key: null, lod_bytes: null });
  assert.equal((await request(`captures/${capture.id}/scene?lod=0`)).status, 404);
  assert.equal((await worker(`${first.id}/result.lod.spz`, 'PUT', lodFixture(), first.lease)).status, 409);
  await settle();
  assert.deepEqual(await lodKeys(capture.id), []);
});

// ---- S13: alignment checkpoints (PRD R3.6, spec §7.14) -----------------------------------------
const checkpointHeaders = (lease, { backend = 'brush', version = 'mac-colmap-1@1600', inputs = 'ab'.repeat(32) } = {}) => ({
  authorization: `Bearer ${token}`, 'x-job-lease': lease, 'x-checkpoint-backend': backend, 'x-checkpoint-version': version, 'x-checkpoint-inputs': inputs,
});
const putCheckpoint = (id, body, lease, meta) => request(`worker/${id}/checkpoint`, 'PUT', body, checkpointHeaders(lease, meta));
const checkpointFixture = text => gzipSync(Buffer.from(`checkpoint archive ${text}`.padEnd(600, '.')));
const checkpointKeys = id => listKeys(`${id}/checkpoints/`);
const checkpointRow = async id => ({ ...await (await mf.getD1Database('DB')).prepare('SELECT checkpoint_key,checkpoint_bytes,checkpoint_backend,checkpoint_version,checkpoint_inputs FROM captures WHERE id=?').bind(id).first() });

test('a checkpoint is recorded after alignment under the live lease, replaced by the newest, and offered to the next claim', async () => {
  const { capture, job } = await queuedAndClaimed();
  assert.equal(job.checkpoint, null, 'a capture with no checkpoint advertises null');
  const first = checkpointFixture('first');
  assert.equal((await putCheckpoint(job.id, first, job.lease)).status, 409, 'not before alignment has finished');
  assert.equal((await worker(`${job.id}/checkpoint`, 'GET', null, job.lease)).status, 404, 'nothing to download yet');
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'training' }, job.lease)).status, 200);
  assert.equal((await putCheckpoint(job.id, first, 'other-lease')).status, 409);
  assert.equal((await request(`worker/${job.id}/checkpoint`, 'PUT', first, { 'x-job-lease': job.lease })).status, 401, 'workers only');
  for (const meta of [{ backend: 'gsplat' }, { backend: '' }, { version: '' }, { version: 'a b' }, { version: 'x'.repeat(65) }, { inputs: 'AB'.repeat(32) }, { inputs: 'ab' }]) {
    assert.equal((await putCheckpoint(job.id, first, job.lease, meta)).status, 400, JSON.stringify(meta));
  }
  assert.equal((await request(`worker/${job.id}/checkpoint`, 'PUT', first, { authorization: `Bearer ${token}`, 'x-job-lease': job.lease })).status, 400, 'metadata is required');
  assert.equal((await putCheckpoint(job.id, Buffer.from('a plain tar is not accepted, gzip only'), job.lease)).status, 400);
  const oversized = await putCheckpoint(job.id, Buffer.alloc(64 * 1024 * 1024 + 1), job.lease)
    .then(response => response.status, error => error?.cause?.code ?? error?.code ?? String(error));
  assert.ok([413, 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(oversized), `oversized checkpoint refused (got ${oversized})`);
  assert.deepEqual(await checkpointKeys(capture.id), [], 'nothing was stored');
  assert.equal((await view(capture.id)).status, 'training', 'a refused checkpoint does not end the attempt');

  assert.equal((await putCheckpoint(job.id, first, job.lease)).status, 200);
  const replacement = checkpointFixture('replacement, a little longer');
  await worker(`${job.id}/status`, 'PATCH', { status: 'exporting' }, job.lease);
  assert.equal((await putCheckpoint(job.id, replacement, job.lease, { inputs: 'cd'.repeat(32) })).status, 200, 'exporting is still after alignment');
  const keys = await checkpointKeys(capture.id);
  assert.equal(keys.length, 1, 'the replaced checkpoint is deleted');
  assert.match(keys[0], new RegExp(`^${capture.id}/checkpoints/alignment\\.[0-9a-f-]{36}\\.tar\\.gz$`));
  assert.deepEqual(await checkpointRow(capture.id), { checkpoint_key: keys[0], checkpoint_bytes: replacement.length, checkpoint_backend: 'brush', checkpoint_version: 'mac-colmap-1@1600', checkpoint_inputs: 'cd'.repeat(32) });

  const served = await worker(`${job.id}/checkpoint`, 'GET', null, job.lease);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'application/gzip');
  assert.equal(served.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), replacement);
  assert.equal((await worker(`${job.id}/checkpoint`, 'GET', null, 'other-lease')).status, 409);
  // Owners never see it: no route serves it and their JSON holds no trace of it.
  for (const path of [`captures/${capture.id}/checkpoint`, `captures/${capture.id}/checkpoints`]) assert.equal((await request(path)).status, 404, path);
  const ownerText = JSON.stringify(await (await request(`captures/${capture.id}`)).json()) + JSON.stringify(await (await request('captures')).json());
  for (const secret of ['checkpoint', 'mac-colmap', 'cd'.repeat(32)]) assert.ok(!ownerText.includes(secret), `owner JSON leaks ${secret}`);

  // The attempt fails: the checkpoint is the capture's, so failure, attempt GC and resubmit keep it.
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'failed', error: 'Out of memory.' }, job.lease)).status, 200);
  await gcRun();
  assert.deepEqual(await checkpointKeys(capture.id), keys);
  assert.equal((await request(`captures/${capture.id}/submit`, 'POST')).status, 200);
  assert.equal((await checkpointRow(capture.id)).checkpoint_key, keys[0], 'resubmit keeps it');
  const retry = await claim(capture.id);
  assert.deepEqual(retry.checkpoint, { backend: 'brush', version: 'mac-colmap-1@1600', inputs: 'cd'.repeat(32), bytes: replacement.length });
  assert.ok(!JSON.stringify(retry).includes(keys[0]), 'the claim never names the R2 key');
  assert.equal((await worker(`${job.id}/checkpoint`, 'GET', null, job.lease)).status, 409, 'the old lease cannot read it');
  const again = await worker(`${retry.id}/checkpoint`, 'GET', null, retry.lease);
  assert.equal(again.status, 200, 'the retry may download it while aligning');
  assert.deepEqual(Buffer.from(await again.arrayBuffer()), replacement);
  assert.equal((await putCheckpoint(retry.id, first, job.lease)).status, 409, 'the old lease cannot replace it');

  // Publishing and the GC that follows leave it alone; deleting the capture removes it.
  await toExporting(retry);
  assert.equal((await worker(`${retry.id}/result`, 'PUT', splat(13), retry.lease)).status, 200);
  await settle();
  await gcRun();
  assert.deepEqual(await checkpointKeys(capture.id), keys);
  assert.equal((await request(`captures/${capture.id}`, 'DELETE')).status, 200);
  assert.deepEqual(await listKeys(`${capture.id}/`), [], 'the purge covers checkpoints/');
});

test('a checkpoint whose lease expires mid-upload is not recorded; the capture keeps its previous one', async () => {
  const { capture, job } = await queuedAndClaimed();
  await worker(`${job.id}/status`, 'PATCH', { status: 'training' }, job.lease);
  const kept = checkpointFixture('kept');
  assert.equal((await putCheckpoint(job.id, kept, job.lease)).status, 200);
  const recorded = await checkpointRow(capture.id);

  const late = checkpointFixture('late');
  const held = heldRequest(`worker/${capture.id}/checkpoint`, checkpointHeaders(job.lease, { inputs: 'ef'.repeat(32) }), late.length);
  held.send(late.subarray(0, 40));
  await settle();
  // The worker stopped heartbeating: its lease is stale by the time the upload completes.
  await (await mf.getD1Database('DB')).prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, capture.id).run();
  held.send(late.subarray(40));
  held.end();
  assert.equal((await held.response).status, 409);
  assert.deepEqual(await checkpointRow(capture.id), recorded, 'the previous checkpoint stays recorded');
  assert.deepEqual(await checkpointKeys(capture.id), [recorded.checkpoint_key], 'the unrecorded upload was deleted');
  const failed = await view(capture.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /stopped responding/);
});

// ---- S18a: API hardening (audit F2–F6) --------------------------------------------------------
const as = who => ({ 'oai-authenticated-user-email': who });
/** A capture whose photos are given as [name, bytes, mime]; 1×1 PNGs fill it up to the 12-photo minimum. */
async function captureOf(who, photos = []) {
  const all = [...photos, ...Array.from({ length: Math.max(0, 12 - photos.length) }, (_, i) => [`fill-${i}.png`, png, 'image/png'])];
  const created = await request('captures', 'POST', { name: 'S18a fixture', images: all.map(([name, bytes, mime]) => ({ name, bytes: bytes.length, mime })) }, as(who));
  assert.equal(created.status, 201);
  const capture = await created.json();
  return { capture, photos: all.map(([name, bytes, mime], i) => ({ name, bytes, mime, image: capture.images[i] })) };
}
const putPhoto = (who, id, image, bytes) => request(`captures/${id}/images/${image.id}`, 'PUT', bytes, as(who));
/** A JPEG with a baseline frame header of the given size and a scan with `scan` after it: structure only, nothing decodable. */
function jpegOf(width, height, scan = [0x12, 0x34]) {
  const sof = [0xff, 0xc0, 0x00, 0x11, 8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const sos = [0xff, 0xda, 0x00, 0x0c, 3, 1, 0x00, 2, 0x11, 3, 0x11, 0x00, 0x3f, 0x00];
  return Buffer.from([0xff, 0xd8, ...sof, ...sos, ...scan, 0xff, 0xd9]);
}
/** A PNG with the given IHDR size and these IDAT chunks (default: one with data). CRCs are not checked, so they are zero. */
function pngOf(width, height, { idats = [Buffer.from([0x78, 0x9c, 0x03, 0x00])] } = {}) {
  const chunk = (type, data) => { const out = Buffer.alloc(12 + data.length); out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8); return out; };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', ihdr), ...idats.map(data => chunk('IDAT', data)), chunk('IEND', Buffer.alloc(0))]);
}

test('S18a (F3): a photo must be a whole JPEG or PNG within the 50 MP decode cap', async () => {
  const who = 'photo-checks@example.invalid';
  const camera = readFileSync('tests/fixtures/rotated-exif6.jpg');
  const sos = camera.indexOf(Buffer.from([0xff, 0xda]));
  const scanStart = sos + 2 + camera.readUInt16BE(sos + 2);
  const refused = [
    ['four-bytes.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg', /not a readable JPEG photo/],
    ['no-scan.jpg', camera.subarray(0, sos), 'image/jpeg', /not a readable JPEG photo/],
    ['cut-after-scan-header.jpg', Buffer.concat([camera.subarray(0, scanStart), Buffer.from([0xff, 0xd9])]), 'image/jpeg', /not a readable JPEG photo/],
    ['no-scan-data.jpg', jpegOf(16, 16, []), 'image/jpeg', /not a readable JPEG photo/],
    ['no-frame.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x08, 1, 1, 0x00, 0x00, 0x3f, 0x00, 0x12, 0xff, 0xd9]), 'image/jpeg', /not a readable JPEG photo/],
    ['huge.jpg', jpegOf(8000, 8000), 'image/jpeg', /8000 × 8000 pixels \(64 MP\), over the 50 MP limit/],
    ['huge.png', pngOf(10000, 10000), 'image/png', /10000 × 10000 pixels \(100 MP\), over the 50 MP limit/],
    ['no-data.png', pngOf(16, 16, { idats: [] }), 'image/png', /not a readable PNG photo/],
    ['only-empty-data.png', pngOf(16, 16, { idats: [Buffer.alloc(0), Buffer.alloc(0)] }), 'image/png', /not a readable PNG photo/],
    ['jpeg-named-png.png', camera, 'image/png', /not a readable PNG photo/],
  ];
  const accepted = [
    ['camera.jpg', camera, 'image/jpeg'], ['at-the-limit.jpg', jpegOf(10000, 5000), 'image/jpeg'], ['small.png', pngOf(640, 480), 'image/png'],
    // 0xFF 0x00 is a stuffed data byte, not a marker; the PNG spec allows zero-length IDAT chunks.
    ['stuffed-scan.jpg', jpegOf(16, 16, [0xff, 0x00, 0x12]), 'image/jpeg'],
    ['empty-then-data.png', pngOf(16, 16, { idats: [Buffer.alloc(0), Buffer.from([0x78, 0x9c, 0x03, 0x00])] }), 'image/png'],
  ];
  const { capture, photos } = await captureOf(who, [...refused, ...accepted]);
  for (const [index, [name, , , message]] of refused.entries()) {
    const response = await putPhoto(who, capture.id, photos[index].image, photos[index].bytes);
    assert.equal(response.status, 400, name);
    assert.match((await response.json()).error, message, name);
  }
  assert.deepEqual(await listKeys(`${capture.id}/`), [], 'nothing refused is stored');
  for (const { name, bytes, image } of photos.slice(refused.length)) assert.equal((await putPhoto(who, capture.id, image, bytes)).status, 200, name);
  const { capture: row } = await (await request(`captures/${capture.id}`, 'GET', null, as(who))).json();
  assert.equal(row.uploaded_count, photos.length - refused.length);
});

test('S18a (F4): concurrent PUTs of one photo leave exactly the object its row references', async () => {
  const who = 'photo-race@example.invalid';
  const { capture, photos } = await captureOf(who);
  for (const { image, bytes } of photos) assert.equal((await putPhoto(who, capture.id, image, bytes)).status, 200);
  const target = photos[0].image;
  // Both re-uploads read the row (and its current object key) before either stores anything…
  const racers = [heldRequest(`captures/${capture.id}/images/${target.id}`, as(who), png.length), heldRequest(`captures/${capture.id}/images/${target.id}`, as(who), png.length)];
  for (const racer of racers) racer.send(png.subarray(0, 10));
  await settle();
  // …then both finish. One moves the reference; the other deletes the object it stored.
  for (const racer of racers) { racer.send(png.subarray(10)); racer.end(); }
  assert.deepEqual((await Promise.all(racers.map(r => r.response))).map(r => r.status), [200, 200]);
  const keys = await listKeys(`${capture.id}/uploads/${target.id}/`);
  const row = await (await mf.getD1Database('DB')).prepare('SELECT object_key, uploaded FROM images WHERE id=?').bind(target.id).first();
  assert.deepEqual(keys, [row.object_key], 'no object is left that nothing references');
  assert.equal(row.uploaded, 1);
  const served = await request(`captures/${capture.id}/images/${target.id}`, 'GET', null, as(who));
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), png);
  assert.equal((await (await request(`captures/${capture.id}`, 'GET', null, as(who))).json()).capture.uploaded_count, 12);
});

/** A request body with no Content-Length (sent chunked), fed by hand. */
function streamedRequest(path, headers, method = 'POST') {
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const response = mf.dispatchFetch(`http://localhost/api/${path}`, { method, headers, body, duplex: 'half' });
  return { response, send: bytes => controller.enqueue(new Uint8Array(bytes)), end: () => { try { controller.close(); } catch { /* already cancelled */ } } };
}
const within = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(() => resolve(null), ms))]);

test('S18a (F5): the claim body is capped while it streams, before anything is claimed', async () => {
  const { capture } = await (async () => {
    const made = await captureOf('claim-cap@example.invalid');
    for (const { image, bytes } of made.photos) await putPhoto('claim-cap@example.invalid', made.capture.id, image, bytes);
    assert.equal((await request(`captures/${made.capture.id}/submit`, 'POST', null, as('claim-cap@example.invalid'))).status, 200);
    return made;
  })();
  const held = streamedRequest('worker/claim', { authorization: `Bearer ${token}` });
  held.send(Buffer.from('{"preview":true,"padding":"'));
  held.send(Buffer.alloc(5000, 0x61));
  // The body never ends: only a reader that stops at the cap can answer.
  const response = await within(held.response, 5000);
  held.end();
  assert.ok(response, 'answered before the body ended');
  assert.equal(response.status, 413);
  assert.equal((await (await request(`captures/${capture.id}`, 'GET', null, as('claim-cap@example.invalid'))).json()).capture.status, 'queued', 'nothing was claimed');
  // A normal claim still works.
  const job = await claim(capture.id);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'failed', error: 'test cleanup' }, job.lease)).status, 200);
});

test('S18a (F6): a result PLY must be binary little-endian Gaussian, exactly as long as its header says', async () => {
  const { capture, job } = await queuedAndClaimed();
  await toExporting(job);
  const floats = ['x', 'y', 'z', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3', 'f_dc_0', 'f_dc_1', 'f_dc_2'].map(p => `property float ${p}`);
  const body = (count, stride = 56) => Buffer.alloc(count * stride);
  const one = splatPly(5);
  const refused = {
    ascii: Buffer.concat([plyHeader({ format: 'format ascii 1.0' }), body(1)]),
    'big-endian': Buffer.concat([plyHeader({ format: 'format binary_big_endian 1.0' }), body(1)]),
    'no format line': Buffer.concat([plyHeader({ format: 'comment no format' }), body(1)]),
    'two format lines': Buffer.concat([plyHeader({ format: 'format binary_little_endian 1.0\nformat binary_little_endian 1.0' }), body(1)]),
    'over 10 million splats': Buffer.concat([plyHeader({ count: 10_000_001 }), body(1)]),
    'an absurd count': Buffer.concat([plyHeader({ count: '99999999999999999999' }), body(1)]),
    'zero splats': plyHeader({ count: 0 }),
    'a second vertex element': Buffer.concat([plyHeader({ format: 'format binary_little_endian 1.0\nelement vertex 1' }), body(1)]),
    'a non-empty face element': Buffer.concat([plyHeader({ properties: [...floats, 'element face 1', 'property uchar n'] }), body(1), Buffer.alloc(1)]),
    short: one.subarray(0, one.length - 4),
    padded: Buffer.concat([one, Buffer.alloc(4)]),
    'a list property': Buffer.concat([plyHeader({ properties: [...floats, 'property list uchar int extra'] }), body(1)]),
    'a duplicate property': Buffer.concat([plyHeader({ properties: [...floats, 'property float x'] }), body(1, 60)]),
    'a double position': Buffer.concat([plyHeader({ properties: floats.map(p => p === 'property float x' ? 'property double x' : p) }), body(1, 60)]),
    'an unknown type': Buffer.concat([plyHeader({ properties: [...floats, 'property quad w'] }), body(1, 60)]),
    'a missing property': Buffer.concat([plyHeader({ properties: floats.slice(1) }), body(1, 52)]),
    'a binary header byte': Buffer.concat([Buffer.from('ply\ncomment \x01\n'), plyHeader().subarray(4), body(1)]),
    'no end_header': Buffer.from(`ply\nformat binary_little_endian 1.0\nelement vertex 1\n${floats.join('\n')}\n`.padEnd(17000, 'x')),
  };
  for (const [name, bytes] of Object.entries(refused)) {
    const response = await worker(`${job.id}/result`, 'PUT', bytes, job.lease);
    assert.equal(response.status, 400, name);
    assert.match((await response.json()).error, /binary little-endian Gaussian-splat PLY/, name);
  }
  assert.deepEqual(await listKeys(`${capture.id}/attempts/`), [], 'nothing refused is stored');
  // A real export: comments, spherical harmonics, a byte-sized extra and an empty face element, two splats.
  const extras = [...Array.from({ length: 9 }, (_, i) => `property float f_rest_${i}`), 'property uchar flags'];
  const header = Buffer.from(`ply\r\ncomment written by a trainer\r\nformat binary_little_endian 1.0\r\nelement vertex 2\r\n${[...floats, ...extras].join('\r\n')}\r\nelement face 0\r\nend_header\r\n`);
  const valid = Buffer.concat([header, body(2, 56 + 9 * 4 + 1)]);
  assert.equal((await worker(`${job.id}/result`, 'PUT', valid, job.lease)).status, 200);
  assert.equal((await (await request(`captures/${capture.id}`)).json()).capture.status, 'ready');
});

test('S18a (F2): an owner may have 10 captures uploading or processing at once', async () => {
  const who = 'busy-owner@example.invalid';
  const made = [];
  for (let i = 0; i < 9; i++) made.push(await captureOf(who));
  const ids = made.map(({ capture }) => capture.id);
  // The cap is inside the INSERT, so concurrent creates cannot both take the last slot.
  const racing = await Promise.all(Array.from({ length: 3 }, () => request('captures', 'POST', manifest(), as(who))));
  assert.deepEqual(racing.map(r => r.status).sort(), [201, 409, 409]);
  for (const response of racing.filter(r => r.status === 409)) {
    assert.match((await response.json()).error, /^You already have 10 captures uploading or processing\. Wait for one to finish, or delete one that is still uploading/);
  }
  const video = await request('captures', 'POST', { name: 'Clip', source: 'video', video: { name: 'clip.mp4', bytes: 1024, mime: 'video/mp4' } }, as(who));
  assert.equal(video.status, 409);
  const db = await mf.getD1Database('DB');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM captures WHERE owner=?").bind(who).first()).n, 10, 'no row and no photo rows for refused creates');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM images WHERE capture_id IN (SELECT id FROM captures WHERE owner=?)").bind(who).first()).n, 120);
  // Another owner is unaffected; a deleted capture frees its slot; a ready or failed one does not hold one.
  assert.equal((await request('captures', 'POST', manifest(), as('someone-else@example.invalid'))).status, 201);
  assert.equal((await request(`captures/${ids[0]}`, 'DELETE', null, as(who))).status, 200);
  await db.prepare("UPDATE captures SET status='ready' WHERE id=?").bind(ids[1]).run();
  // ids[2] is complete before it fails, so only the quota can refuse its retry.
  for (const { image, bytes } of made[2].photos) assert.equal((await putPhoto(who, ids[2], image, bytes)).status, 200);
  await db.prepare("UPDATE captures SET status='failed' WHERE id=?").bind(ids[2]).run();
  for (let i = 0; i < 3; i++) assert.equal((await request('captures', 'POST', manifest(), as(who))).status, 201);
  assert.equal((await request('captures', 'POST', manifest(), as(who))).status, 409);
  // Resubmitting the failed capture would make 11 active: refused with the same message, and it stays failed.
  const resubmit = await request(`captures/${ids[2]}/submit`, 'POST', null, as(who));
  assert.equal(resubmit.status, 409);
  assert.match((await resubmit.json()).error, /^You already have 10 captures/);
  assert.equal((await db.prepare('SELECT status FROM captures WHERE id=?').bind(ids[2]).first()).status, 'failed');
  // Deleting an uploading capture frees a slot, and the same retry is queued.
  assert.equal((await request(`captures/${ids[3]}`, 'DELETE', null, as(who))).status, 200);
  const retried = await request(`captures/${ids[2]}/submit`, 'POST', null, as(who));
  assert.equal(retried.status, 200);
  assert.deepEqual(await retried.json(), { status: 'queued' });
  // Clean up: nothing of this owner stays active for later tests.
  await db.prepare("UPDATE captures SET status='failed' WHERE owner=? AND status IN ('uploading','queued')").bind(who).run();
});

test('S18a (F2): an owner may keep at most 20 GB', async () => {
  const who = 'full-owner@example.invalid';
  const db = await mf.getD1Database('DB');
  const cap = 20 * 1024 ** 3;
  const photos = 12 * png.length;
  // A stored result that leaves room for exactly one more 12-photo capture.
  await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,result_key,result_bytes) VALUES ('quota-ready',?,'Big','ready',?,?,0,'quota-ready/result.ply',?)")
    .bind(who, Date.now(), Date.now(), cap - photos - photos + 1).run();
  assert.equal((await request('captures', 'POST', manifest(), as(who))).status, 201);
  const full = await request('captures', 'POST', manifest(), as(who));
  assert.equal(full.status, 409);
  assert.match((await full.json()).error, /^This capture would take your storage past 20 GB \(20\.0 GB used\)\. Delete captures you no longer need/);
  const video = await request('captures', 'POST', { name: 'Clip', source: 'video', video: { name: 'clip.mp4', bytes: 1024, mime: 'video/mp4' } }, as(who));
  assert.equal(video.status, 409);
  // Deleting the big capture frees its bytes at once.
  assert.equal((await request('captures/quota-ready', 'DELETE', null, as(who))).status, 200);
  assert.equal((await request('captures', 'POST', manifest(), as(who))).status, 201);
  await db.prepare("UPDATE captures SET status='failed' WHERE owner=? AND status='uploading'").bind(who).run();
});

// S26. Check the whole allowlist, including every link, against real publication and actual downloads.
test('capture report is a private current-attempt snapshot of the published files', async () => {
  const { job } = await queuedAndClaimed();
  const base = `captures/${job.id}`, path = `${base}/report.json`;
  assert.equal((await request(path)).status, 409);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'training', metrics: { alignment_ratio: 0.875 } }, job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', { status: 'exporting' }, job.lease)).status, 200);
  const ply = splat(24), spz = spzFixture(24), lod = spzFixture(9, { shDegree: 0 });
  assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spz, job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/result.lod.spz`, 'PUT', lod, job.lease)).status, 200);
  assert.equal((await request(path)).status, 409);
  assert.equal((await worker(`${job.id}/result`, 'PUT', ply, job.lease)).status, 200);
  const { capture } = await (await request(base)).json();
  const response = await request(path);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.match(response.headers.get('content-disposition'), new RegExp(`^attachment; filename="capture-${job.id}-report\\.json"$`));
  const report = await response.json();
  assert.deepEqual(report, {
    schema_version: 1, scope: 'current_attempt', capture_id: job.id, source_kind: 'photos', status: 'ready',
    declared_photo_count: 12, extracted_frame_count: null, alignment_ratio: 0.875,
    timestamps_ms: { queued: capture.queued_at, previewing: null, aligning: capture.aligning_at,
      training: capture.training_at, exporting: capture.exporting_at, ready: capture.ready_at, failed: null },
    artifacts: {
      ply: { bytes: ply.length, path: `/api/${base}/result.ply?download` },
      spz: { bytes: spz.length, path: `/api/${base}/scene` },
      lod_spz: { bytes: lod.length, path: `/api/${base}/scene?lod=0` },
    },
  });
  for (const [kind, bytes] of Object.entries({ ply, spz, lod_spz: lod })) {
    const download = report.artifacts[kind].path.slice('/api/'.length);
    assert.deepEqual(Buffer.from(await (await request(download)).arrayBuffer()), bytes);
    assert.equal((await mf.dispatchFetch(`http://localhost/api/${download}`)).status, 401);
  }
  assert.equal((await mf.dispatchFetch(`http://localhost/api/${path}`)).status, 401);
  assert.equal((await request(path, 'GET', null, { 'oai-authenticated-user-email': 'other@example.invalid' })).status, 404);
  assert.equal((await request(path, 'POST', {})).status, 405);
  assert.equal((await request(`${path}/extra`)).status, 404);
  assert.equal((await request(base, 'DELETE')).status, 200);
  assert.equal((await request(path)).status, 404);
});

test('failed report excludes free text and unpublished files, then retry replaces all measurements', async () => {
  const { job } = await queuedAndClaimed();
  const path = `captures/${job.id}/report.json`;
  await toExporting(job);
  assert.equal((await worker(`${job.id}/result.spz`, 'PUT', spzFixture(), job.lease)).status, 200);
  assert.equal((await worker(`${job.id}/status`, 'PATCH', {
    status: 'failed', error: `/private/frames/frame-0.png ${owner} ${job.lease}`, metrics: { alignment_ratio: 0 },
  }, job.lease)).status, 200);
  const failed = await (await request(path)).json();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.alignment_ratio, 0);
  assert.deepEqual(failed.artifacts, {});
  assert.ok(failed.timestamps_ms.failed > 0);
  for (const secret of [owner, job.lease, 'private', 'frame-0', 'Integration fixture', 'error', 'checkpoint']) {
    assert.ok(!JSON.stringify(failed).includes(secret), secret);
  }
  assert.equal((await request(`captures/${job.id}/submit`, 'POST')).status, 200);
  assert.equal((await request(path)).status, 409);
  const next = await claim(job.id);
  const db = await mf.getD1Database('DB');
  await db.prepare('UPDATE captures SET updated_at=? WHERE id=?').bind(Date.now() - 11 * 60_000, next.id).run();
  const expired = await (await request(path)).json();
  assert.equal(expired.status, 'failed');
  assert.ok(expired.timestamps_ms.queued >= failed.timestamps_ms.failed);
  assert.equal(expired.timestamps_ms.training, null);
  assert.equal(expired.timestamps_ms.exporting, null);
  assert.equal(expired.alignment_ratio, null);
  assert.deepEqual(expired.artifacts, {});
});

test('capture report preserves unknown legacy times and distinguishes videos from photo manifests', async () => {
  const db = await mf.getD1Database('DB'), bucket = await mf.getR2Bucket('BUCKET');
  for (const [source, count] of [['video', 0], ['photos', 14]]) {
    const id = `report-legacy-${source}`, ply = splat(12);
    await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,source_kind,result_bytes,checkpoint_version) VALUES (?,?,?,'ready',1,2,?,?,?,?)")
      .bind(id, owner, 'Should be omitted', count, source, ply.length, 'hidden-version').run();
    await bucket.put(`${id}/result.ply`, ply);
    const report = await (await request(`captures/${id}/report.json`)).json();
    assert.deepEqual(report, {
      schema_version: 1, scope: 'current_attempt', capture_id: id, source_kind: source, status: 'ready',
      declared_photo_count: count || null, extracted_frame_count: null, alignment_ratio: null,
      timestamps_ms: { queued: null, previewing: null, aligning: null, training: null, exporting: null, ready: null, failed: null },
      artifacts: { ply: { bytes: ply.length, path: `/api/captures/${id}/result.ply?download` } },
    });
    assert.deepEqual(Buffer.from(await (await request(`captures/${id}/result.ply?download`)).arrayBuffer()), ply);
  }
});

// S27. Python's zipfile is the format used by the real processor. This checks the storage contract.
// The Mac exporter and clean reader tests cover actual COLMAP model and pixel correspondence.
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function researchFixture(job, ply, options = {}) {
  const frames = job.images.map(({ id }, i) => ({ id, registered: true, path: `images/frame_${String(i).padStart(5, '0')}.png` }));
  const names = [...frames.map(f => f.path), 'sparse/cameras.bin', 'sparse/images.bin', 'sparse/points3D.bin'];
  const files = Object.fromEntries(names.map(name => [name, { bytes: 3, sha256: sha('xyz') }]));
  const meta = { version: 1, capture_id: job.id, frames, files, ply_sha256: sha(ply), ...options };
  return execFileSync(process.env.PYTHON ?? 'python3', ['-c', `
import io, json, sys, zipfile
z = io.BytesIO()
manifest = sys.stdin.buffer.read()
with zipfile.ZipFile(z, 'w') as archive:
    archive.writestr('manifest.json', manifest)
    for name in json.loads(manifest)['files']:
        archive.writestr(name, b'xyz')
sys.stdout.buffer.write(z.getvalue())
`], { input: JSON.stringify(meta) });
}
const uploadResearch = (job, body, hash = sha(body)) => request(`worker/${job.id}/research.zip`, 'PUT', body,
  { authorization: `Bearer ${token}`, 'x-job-lease': job.lease, 'x-research-sha256': hash });
const researchClaim = async id => {
  const { job } = await (await worker('claim', 'POST', { research_export: true })).json();
  assert.equal(job?.id, id);
  assert.equal(job.research_export, true);
  return job;
};
async function requestResearch() {
  const { id } = await uploadedCapture({ research_export: true });
  assert.equal((await request(`captures/${id}/submit`, 'POST')).status, 200);
  return id;
}

test('S27 opt-in is explicit, immutable, photo-only and requires a capable processor', async () => {
  for (const invalid of ['true', 1, null]) {
    assert.equal((await request('captures', 'POST', { ...manifest(), research_export: invalid })).status, 400);
  }
  assert.equal((await request('captures', 'POST', { source: 'video', name: 'Video', research_export: true,
    video: { name: 'clip.mp4', bytes: 4000, mime: 'video/mp4' } })).status, 400);
  const id = await requestResearch();
  const detail = async () => (await (await request(`captures/${id}`)).json()).capture;
  assert.equal((await detail()).research_export, 1);
  await request(`captures/${id}`, 'PATCH', { name: 'New name', research_export: false });
  assert.equal((await detail()).research_export, 1);
  const regular = await queuedAndClaimed();
  assert.equal(regular.job.research_export, false);
  await toExporting(regular.job);
  assert.equal((await uploadResearch(regular.job, Buffer.from('not opted in'))).status, 409);
  assert.equal((await worker(`${regular.job.id}/result`, 'PUT', splat(1), regular.job.lease)).status, 200);
  assert.equal((await request(`captures/${regular.job.id}/research.zip`)).status, 404);
  assert.equal((await (await worker('claim', 'POST', { research_export: 'true' })).json()).job, null);
  const job = await researchClaim(id);
  assert.equal((await worker(`${id}/status`, 'PATCH', { status: 'training', metrics: { extracted_frame_count: 12 } }, job.lease)).status, 400);
  assert.equal((await uploadResearch(job, Buffer.from('too early'))).status, 409);
  await worker(`${id}/status`, 'PATCH', { status: 'failed' }, job.lease);
});

test('S27 validates ZIP, frame IDs and PLY digest, then publishes only the matching owner package', async () => {
  const id = await requestResearch(), job = await researchClaim(id);
  const base = `captures/${id}`, path = `${base}/research.zip`, ply = splat(27);
  await toExporting(job);
  const spz = spzFixture(16);
  assert.equal((await worker(`${id}/result.spz`, 'PUT', spz, job.lease)).status, 200);
  assert.equal((await worker(`${id}/result`, 'PUT', ply, job.lease)).status, 409);
  const zip = researchFixture(job, ply, { padding: 'x'.repeat(30000) });
  const other = { ...job, images: job.images.slice().reverse() };
  for (const bad of [Buffer.from('not a zip'), zip.subarray(0, -1), researchFixture(job, ply, { capture_id: 'other' }), researchFixture(other, ply)]) {
    assert.equal((await uploadResearch(job, bad)).status, 400);
  }
  assert.equal((await uploadResearch(job, zip, '0'.repeat(64))).status, 400);
  assert.equal((await uploadResearch(job, zip)).status, 200);
  assert.equal((await request(path)).status, 404);
  const pending = (await (await request(base)).json()).capture;
  assert.equal(pending.research_bytes, null);
  assert.equal('research_key' in pending, false);
  assert.equal((await worker(`${id}/result`, 'PUT', splat(28), job.lease)).status, 400);
  assert.equal((await worker(`${id}/result`, 'PUT', ply, job.lease)).status, 200);
  assert.equal((await uploadResearch(job, zip)).status, 200);
  const ready = (await (await request(base)).json()).capture;
  assert.equal(ready.research_bytes, zip.length);
  assert.equal(ready.status, 'ready');
  assert.equal((await listKeys(`${id}/attempts/`)).length, 3, 'GC keeps exactly ZIP, PLY and SPZ');
  const report = await (await request(`${base}/report.json`)).json();
  assert.deepEqual(report.artifacts.colmap_zip, { bytes: zip.length, path: `/api/${path}`, sha256: sha(zip) });
  assert.equal(report.artifacts.ply.sha256, sha(ply));
  assert.deepEqual(Buffer.from(await (await request(`${base}/scene`)).arrayBuffer()), spz);
  const download = await request(path);
  assert.equal(download.headers.get('cache-control'), 'private, no-store');
  assert.equal(download.headers.get('content-type'), 'application/zip');
  assert.match(download.headers.get('content-disposition'), /attachment; filename=.*\.zip"/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), zip);
  assert.equal((await request(path, 'GET', null, { 'oai-authenticated-user-email': 'someone-else@example.invalid' })).status, 404);
  assert.equal((await mf.dispatchFetch(`http://localhost/api/${path}`)).status, 401);
  assert.equal((await request(base, 'DELETE')).status, 200);
  assert.equal((await request(path)).status, 404);
  assert.deepEqual(await listKeys(`${id}/`), []);
});

test('S27 enforces stored bytes, covers failure and retry, and fences competing PLY and package uploads', async () => {
  const id = await requestResearch(), job = await researchClaim(id), ply = splat(25);
  const db = await mf.getD1Database('DB');
  await toExporting(job);
  const zip = researchFixture(job, ply);
  const row = () => db.prepare('SELECT research_key,research_bytes,research_ply_sha256,research_sha256 FROM captures WHERE id=?').bind(id).first();
  const empty = { research_key: null, research_bytes: null, research_ply_sha256: null, research_sha256: null };
  await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,result_bytes) VALUES ('full-s27',?,'quota','ready',1,1,12,?)")
    .bind(owner, 20 * 1024 ** 3).run();
  try {
    assert.equal((await uploadResearch(job, zip)).status, 413);
    assert.deepEqual(await row(), empty);
    assert.deepEqual(await listKeys(`${id}/attempts/`), []);
  } finally { await db.prepare("DELETE FROM captures WHERE id='full-s27'").run(); }
  assert.equal((await uploadResearch(job, zip)).status, 200);
  assert.equal((await worker(`${id}/status`, 'PATCH', { status: 'failed' }, job.lease)).status, 200);
  assert.deepEqual(await row(), empty);
  assert.equal((await request(`captures/${id}/submit`, 'POST')).status, 200);
  const retry = await researchClaim(id);
  await toExporting(retry);
  assert.equal((await uploadResearch(job, zip)).status, 409);
  assert.equal((await uploadResearch(retry, zip)).status, 200);
  // Old PLY passes its initial check but the package is replaced before the final UPDATE.
  const slow = heldRequest(`worker/${id}/result`, { authorization: `Bearer ${token}`, 'x-job-lease': retry.lease }, ply.length);
  slow.send(ply.subarray(0, 16));
  await settle();
  const next = splat(26), replacement = researchFixture(retry, next);
  assert.equal((await uploadResearch(retry, replacement)).status, 200);
  slow.send(ply.subarray(16)); slow.end();
  assert.ok([400, 409].includes((await slow.response).status));
  assert.equal((await worker(`${id}/result`, 'PUT', next, retry.lease)).status, 200);
  assert.deepEqual(Buffer.from(await (await request(`captures/${id}/research.zip`)).arrayBuffer()), replacement);
  assert.equal((await listKeys(`${id}/attempts/`)).length, 2);
});

test('S27 the same ZIP retried during PLY publication is idempotent and an expired lease loses its ZIP', async () => {
  const id = await requestResearch(), job = await researchClaim(id), ply = splat(42);
  const db = await mf.getD1Database('DB');
  const zip = researchFixture(job, ply);
  await toExporting(job);
  assert.equal((await uploadResearch(job, zip)).status, 200);
  await db.prepare('UPDATE captures SET updated_at=1 WHERE id=?').bind(id).run();
  const expired = await (await request(`captures/${id}`)).json();
  assert.equal(expired.capture.status, 'failed');
  assert.equal((await request(`captures/${id}/research.zip`)).status, 404);
  const refs = await db.prepare('SELECT research_key,research_bytes,research_sha256,research_ply_sha256 FROM captures WHERE id=?').bind(id).first();
  assert.deepEqual(Object.values(refs), [null, null, null, null]);

  assert.equal((await request(`captures/${id}/submit`, 'POST')).status, 200);
  const retry = await researchClaim(id);
  await toExporting(retry);
  assert.equal((await uploadResearch(retry, zip)).status, 200);
  const slow = heldRequest(`worker/${id}/result`, { authorization: `Bearer ${token}`, 'x-job-lease': retry.lease }, ply.length);
  slow.send(ply.subarray(0, 16)); await settle();
  assert.equal((await uploadResearch(retry, zip)).status, 200);
  slow.send(ply.subarray(16)); slow.end();
  assert.equal((await slow.response).status, 200);
  assert.deepEqual(Buffer.from(await (await request(`captures/${id}/research.zip`)).arrayBuffer()), zip);
  assert.equal((await listKeys(`${id}/attempts/`)).length, 2, 'won only the published pair');
});
