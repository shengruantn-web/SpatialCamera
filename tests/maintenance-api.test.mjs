// S30: isolated Worker, D1 and R2. Only the test entrypoint can inject a failed binding.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { applyMigrations } from '../db/migrate.mjs';

const operator = 'a'.repeat(64), worker = 'b'.repeat(64);
const owner = 'private@example.invalid', minute = 60_000;
const auth = { authorization: `Bearer ${operator}` };
const intent = { 'X-Spatial-Maintenance': 'run' };
const post = { method: 'POST', headers: { ...auth, ...intent } };
let script;

before(async () => {
  const result = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import { handleApi } from './worker/api.ts';
      export default { fetch(request, env) {
        const fault = request.headers.get('x-test-fault');
        const bindings = { ...env };
        if (fault === 'missing') delete bindings.MAINTENANCE_TOKEN;
        if (fault === 'shared') bindings.MAINTENANCE_TOKEN = env.WORKER_TOKEN;
        if (fault === 'uppercase') bindings.MAINTENANCE_TOKEN = 'A'.repeat(64);
        if (fault === 'short') bindings.MAINTENANCE_TOKEN = 'a'.repeat(63);
        if (fault === 'storage') bindings.BUCKET = {
          async list() { throw new Error('private-storage-detail'); }
        };
        if (fault === 'abort') bindings.BUCKET = {
          resumeMultipartUpload() { return { async abort() { throw new Error('private-abort-failed'); } }; },
          list(options) { return env.BUCKET.list(options); },
          delete(keys) { return env.BUCKET.delete(keys); },
        };
        if (fault === 'purge' || fault === 'collection') bindings.BUCKET = {
          list(options) {
            const target = fault === 'purge' ? 'private-old/' : 'private-ready/attempts/';
            if (options.prefix === target) throw new Error('private-single-object-failure');
            return env.BUCKET.list(options);
          },
          delete(keys) { return env.BUCKET.delete(keys); },
        };
        return handleApi(request, bindings);
      }};` },
    bundle: true, write: false, format: 'esm', platform: 'browser',
  });
  script = result.outputFiles[0].text;
});

async function site(t) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script, compatibilityDate: '2026-01-01',
    d1Databases: ['DB'], r2Buckets: ['BUCKET'],
    bindings: { WORKER_TOKEN: worker, MAINTENANCE_TOKEN: operator },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB'), bucket = await mf.getR2Bucket('BUCKET');
  await applyMigrations(db);
  const rows = async sql => (await db.prepare(sql).all()).results;
  const snapshot = async () => ({
    captures: await rows('SELECT * FROM captures ORDER BY id'),
    health: await rows('SELECT * FROM worker_health ORDER BY id'),
    objects: (await bucket.list()).objects.map(o => [o.key, o.etag]),
  });
  async function call(route, options = { headers: auth }) {
    const response = await mf.dispatchFetch(`http://localhost/api/maintenance/${route}`, options);
    const text = await response.text();
    for (const secret of [owner, 'private-', operator, worker, '/attempts/']) {
      assert.ok(!text.includes(secret), 'maintenance response leaked private data');
    }
    return { status: response.status, text };
  }
  return { db, bucket, rows, snapshot, call };
}

async function seed(db, bucket) {
  for (const [id, status, age, gc, lease, key] of [
    ['private-queued', 'queued', 30, 0, null, null],
    ['private-stale', 'training', 15, 0, 'private-lease', null],
    ['private-live', 'aligning', 1, 1, 'private-live-lease', null],
    ['private-ready', 'ready', 20, 1, null, 'private-ready/attempts/winner.ply'],
    ['private-old', 'deleting', 80, 0, null, null],
    ['private-new', 'deleting', 5, 0, null, null],
  ]) {
    const at = Date.now() - age * minute;
    await db.prepare(`INSERT INTO captures
      (id,owner,name,status,created_at,updated_at,image_count,gc_pending,lease,result_key)
      VALUES (?,?,?,?,?,?,12,?,?,?)`).bind(id, owner, 'private-name', status, at, at, gc, lease, key).run();
  }
  for (const key of ['private-queued/images/a', 'private-ready/attempts/winner.ply',
    'private-ready/attempts/loser.ply', 'private-old/images/late']) await bucket.put(key, 'private-media');
}

test('only the distinct operator credential on the exact route with explicit intent can start cleanup', async t => {
  const { db, bucket, call, snapshot } = await site(t);
  await seed(db, bucket);
  const initial = await snapshot();
  for (const fault of ['missing', 'short', 'uppercase', 'shared']) {
    const headers = { ...intent, authorization: `Bearer ${fault === 'shared' ? worker : operator}`, 'x-test-fault': fault };
    assert.equal((await call('run', { method: 'POST', headers })).status, 404);
    assert.equal((await call('status', { headers })).status, 404);
  }
  for (const credentials of [{}, { authorization: operator }, { authorization: `Bearer ${worker}` }, { 'oai-authenticated-user-email': owner, origin: 'http://localhost' }]) {
    assert.equal((await call('status', { headers: credentials })).status, 401);
    assert.equal((await call('run', { method: 'POST', headers: { ...credentials, ...intent } })).status, 401);
  }
  for (const [path, options] of [['run', { headers: auth }], ['status', post], ['run/', post], ['run/more', post]]) {
    assert.ok([404, 405].includes((await call(path, options)).status));
  }
  assert.equal((await call('run', { method: 'POST', headers: auth })).status, 400);
  assert.equal((await call('run', { ...post, body: '{}' })).status, 400);
  assert.equal((await call('run?confirm=yes', post)).status, 400);
  for (const extra of [{ origin: 'https://other.invalid' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await call('run', { ...post, headers: { ...post.headers, ...extra } })).status, 403);
  }
  assert.deepEqual(await snapshot(), initial);
});

test('status is read-only and two simultaneous requests share one cleanup slot', async t => {
  const { db, bucket, call, snapshot, rows } = await site(t);
  await seed(db, bucket);
  const initial = await snapshot();
  const probe = await call('status');
  assert.equal(probe.status, 200);
  assert.deepEqual(JSON.parse(probe.text), {
    stale_leases: 1, due_deletions: 1, due_collections: 1, gc_gave_up: 0,
    cron_run_age_s: null, manual_started_age_s: null, manual_completed_age_s: null,
  });
  assert.deepEqual(await snapshot(), initial);
  const runs = await Promise.all([call('run', post), call('run', post)]);
  assert.deepEqual(runs.map(r => r.status).sort(), [200, 429]);
  assert.deepEqual(JSON.parse(runs.find(r => r.status === 200).text), {
    expired_leases: 1, purged_captures: 1, collected_captures: 1, orphan_objects_deleted: 0,
  });
  assert.deepEqual(await rows('SELECT id FROM worker_health ORDER BY id'), [{ id: 'manual_completed' }, { id: 'manual_started' }]);
  const final = await snapshot();
  assert.deepEqual(final.captures.map(c => [c.id, c.status, c.lease, c.gc_pending]), [
    ['private-live', 'aligning', 'private-live-lease', 1],
    ['private-new', 'deleting', null, 0],
    ['private-queued', 'queued', null, 0],
    ['private-ready', 'ready', null, 0],
    ['private-stale', 'failed', null, 0],
  ]);
  assert.deepEqual(final.objects, initial.objects.filter(([key]) => key.endsWith('winner.ply') || key.endsWith('images/a')));
  const after = JSON.parse((await call('status')).text);
  for (const age of [after.manual_started_age_s, after.manual_completed_age_s]) assert.ok(Number.isInteger(age) && age >= 0);
  assert.equal((await call('run', post)).status, 429);
  assert.deepEqual(await snapshot(), final);
  await db.prepare("UPDATE worker_health SET last_seen=? WHERE id='manual_started'").bind(Date.now() - 6 * minute).run();
  assert.equal((await call('run', post)).status, 200);
});

test('recent cron prevents a run, an old cron stays old after manual cleanup', async t => {
  const { db, call, snapshot } = await site(t);
  await db.prepare("INSERT INTO worker_health VALUES ('cron', ?)").bind(Date.now() - 9 * minute).run();
  const initial = await snapshot();
  assert.equal((await call('run', post)).status, 409);
  assert.deepEqual(await snapshot(), initial);
  const old = Date.now() - 11 * minute;
  await db.prepare("UPDATE worker_health SET last_seen=? WHERE id='cron'").bind(old).run();
  assert.equal((await call('run', post)).status, 200);
  assert.equal(await db.prepare("SELECT last_seen FROM worker_health WHERE id='cron'").first('last_seen'), old);
  const age = JSON.parse((await call('status')).text).cron_run_age_s;
  assert.ok(Number.isInteger(age) && age >= 660);
});

test('unreadable R2 fails the probe and a throwing sweep leaves only a start marker', async t => {
  const { call, rows } = await site(t);
  const headers = { ...post.headers, 'x-test-fault': 'storage' };
  assert.equal((await call('status', { headers })).status, 503);
  assert.deepEqual(await rows('SELECT * FROM worker_health'), []);
  assert.equal((await call('run', { method: 'POST', headers })).status, 503);
  assert.deepEqual(await rows('SELECT id FROM worker_health'), [{ id: 'manual_started' }]);
  assert.equal((await call('run', post)).status, 429);
});

test('an abandoned collection stays visible and a failed multipart abort prevents a clean receipt', async t => {
  const { db, bucket, call, rows } = await site(t);
  await seed(db, bucket);
  await db.prepare("UPDATE captures SET gc_pending=6 WHERE id='private-ready'").run();
  await db.prepare("UPDATE captures SET video_key='private-video', video_upload_id='private-id' WHERE id='private-old'").run();
  const before = JSON.parse((await call('status')).text);
  assert.equal(before.due_collections, 0);
  assert.equal(before.gc_gave_up, 1);
  const result = await call('run', { ...post, headers: { ...post.headers, 'x-test-fault': 'abort' } });
  assert.equal(result.status, 503);
  assert.deepEqual(await rows('SELECT id FROM worker_health'), [{ id: 'manual_started' }]);
  assert.ok(await bucket.head('private-ready/attempts/winner.ply'));
  assert.ok(await bucket.head('private-ready/attempts/loser.ply'));
  assert.equal(JSON.parse((await call('status')).text).gc_gave_up, 1);
});

for (const fault of ['purge', 'collection']) {
  test(`an individual ${fault} failure keeps the previous completion and lets the other phase progress`, async t => {
    const { db, bucket, call, rows } = await site(t);
    await seed(db, bucket);
    const previous = Date.now() - 8 * minute;
    await db.prepare("INSERT INTO worker_health VALUES ('manual_completed', ?)").bind(previous).run();
    const result = await call('run', { ...post, headers: { ...post.headers, 'x-test-fault': fault } });
    assert.equal(result.status, 503);
    assert.equal(await db.prepare("SELECT last_seen FROM worker_health WHERE id='manual_completed'").first('last_seen'), previous);
    assert.deepEqual((await rows('SELECT id FROM worker_health ORDER BY id')).map(r => r.id), ['manual_completed', 'manual_started']);
    assert.equal(Boolean(await bucket.head('private-old/images/late')), fault === 'purge');
    assert.equal(Boolean(await bucket.head('private-ready/attempts/loser.ply')), fault === 'collection');
    assert.ok(await bucket.head('private-ready/attempts/winner.ply'));
    assert.ok(await bucket.head('private-queued/images/a'));
    assert.equal((await call('run', post)).status, 429);
  });
}
