import { test, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { applyMigrations } from '../db/migrate.mjs';

let script, mf, db;
const token = 'isolated-scheduling-worker-token-not-production';
before(async () => {
  const output = await build({ stdin: { contents: `import {handleApi, handleScheduled} from './worker/api.ts';
    export default {fetch: handleApi, scheduled(controller,env,ctx) {ctx.waitUntil(handleScheduled(env));}}`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  script = output.outputFiles[0].text;
});
beforeEach(async () => {
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: '2026-01-01', d1Databases: ['DB'], r2Buckets: ['BUCKET'], bindings: { WORKER_TOKEN: token } }));
  db = await mf.getD1Database('DB');
  await applyMigrations(db);
});
afterEach(async () => { await mf?.dispose(); });
async function seed(id, owner, queuedAt, createdAt = queuedAt) {
  await db.prepare("INSERT INTO captures (id,owner,name,status,created_at,updated_at,queued_at,image_count) VALUES (?,?,?,'queued',?,?,?,12)").bind(id, owner, id, createdAt, Date.now(), queuedAt).run();
}
async function claim(body = {}) {
  const response = await mf.dispatchFetch('http://localhost/api/worker/claim', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  assert.equal(response.status, 200);
  return (await response.json()).job;
}
const turns = async () => (await db.prepare('SELECT owner,last_turn FROM owner_dispatch ORDER BY last_turn').all()).results;

test('owners take turns despite an older backlog; empty claims do not change turns', async () => {
  for (const [id, owner, time] of [['a1','A',1],['a2','A',2],['a3','A',3],['b1','B',4],['b2','B',5]]) await seed(id, owner, time);
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await claim()).id);
  assert.deepEqual(ids, ['a1','b1','a2','b2','a3']);
  const before = await turns();
  assert.equal(await claim(), null);
  assert.deepEqual(await turns(), before);
  // Returning owner preserves its place even if its prior attempt failed.
  await db.prepare("UPDATE captures SET status='failed',lease=NULL WHERE owner='B'").run();
  await seed('a4', 'A', 6); await seed('b3', 'B', 7);
  assert.equal((await claim()).id, 'b3');
});

test('per-owner FIFO uses submission time, legacy fallback and stable ID ties', async () => {
  await seed('retry', 'A', 20, 1);
  await seed('new', 'A', 10, 10);
  await seed('legacy', 'A', null, 15);
  await seed('tie-b', 'A', 30, 30); await seed('tie-a', 'A', 30, 30);
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await claim()).id);
  assert.deepEqual(ids, ['new','legacy','retry','tie-a','tie-b']);
});

test('concurrent claims atomically advance turns and assign unique leases', async () => {
  for (let i = 0; i < 4; i++) { await seed(`a${i}`, 'A', i); await seed(`b${i}`, 'B', i + 10); }
  const jobs = await Promise.all(Array.from({length: 6}, () => claim({preview: true})));
  assert.equal(new Set(jobs.map(j => j.id)).size, 6);
  assert.equal(new Set(jobs.map(j => j.lease)).size, 6);
  assert.equal(jobs.filter(j => j.id.startsWith('a')).length, 3);
  assert.ok(jobs.every(j => j.status === 'previewing'));
  assert.deepEqual((await turns()).map(t => t.last_turn), [5,6]);
});

test('a failed dispatch write rolls back the claim and lease', async () => {
  await seed('a1', 'A', 1);
  await db.exec("CREATE TRIGGER reject_turn BEFORE INSERT ON owner_dispatch BEGIN SELECT RAISE(ABORT, 'test dispatch failure'); END");
  const response = await mf.dispatchFetch('http://localhost/api/worker/claim', { method: 'POST', headers: {authorization: `Bearer ${token}`}, body: '{}' });
  assert.equal(response.status, 500);
  const capture = await db.prepare("SELECT status,lease FROM captures WHERE id='a1'").first();
  assert.deepEqual(capture, {status: 'queued', lease: null});
  assert.deepEqual(await turns(), []);
});

test('turn history survives deletion of one capture and is erased with the last tombstone', async () => {
  await seed('a1', 'A', 1); await seed('a2', 'A', 2); await claim();
  await db.prepare("UPDATE captures SET status='deleting',lease=NULL,gc_pending=0,updated_at=? WHERE id='a1'").bind(Date.now()-3_600_001).run();
  await (await mf.getWorker()).scheduled({cron: '*/5 * * * *'});
  assert.equal(await db.prepare("SELECT id FROM captures WHERE id='a1'").first(), null);
  assert.deepEqual(await turns(), [{owner:'A',last_turn:1}]);
  await db.prepare("UPDATE captures SET status='deleting',lease=NULL,gc_pending=0,updated_at=? WHERE id='a2'").bind(Date.now()-3_600_001).run();
  await (await mf.getWorker()).scheduled({cron: '*/5 * * * *'});
  assert.deepEqual(await turns(), []);
});
