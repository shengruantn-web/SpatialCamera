// S15 (PRD X2): the pure metrics computation (lib/metrics.ts) and GET /api/metrics (worker/metrics.ts).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { applyMigrations } from '../db/migrate.mjs';

const MIN = 60_000;
const MB = 1024 * 1024;
const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-6, `${message ?? ''} expected ${expected}, got ${actual}`);

let metrics;
let mf;
let db;
before(async () => {
  const lib = await build({ entryPoints: ['lib/metrics.ts'], bundle: true, write: false, format: 'esm', platform: 'neutral' });
  metrics = await import(`data:text/javascript;base64,${Buffer.from(lib.outputFiles[0].text).toString('base64')}`);
  const worker = await build({ stdin: { contents: `import {handleApi} from "./worker/api.ts"; export default { fetch: (request, env) => handleApi(request, env) };`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: worker.outputFiles[0].text, compatibilityDate: '2026-01-01', d1Databases: ['DB'], r2Buckets: ['BUCKET'] }));
  db = await mf.getD1Database('DB');
  await applyMigrations(db);
});
after(async () => { await mf?.dispose(); });

const row = (overrides = {}) => ({ status: 'ready', queued_at: null, aligning_at: null, training_at: null, exporting_at: null, ready_at: null, alignment_ratio: null, result_bytes: null, spz_bytes: null, ...overrides });
/** A ready row that took `minutes` from queued to ready, 2 min aligning and (minutes - 4) min training. */
const finished = (minutes, extra = {}) => row({ queued_at: 0, aligning_at: MIN, training_at: 3 * MIN, exporting_at: (minutes - 1) * MIN, ready_at: minutes * MIN, ...extra });

test('quantile interpolates linearly and handles edge cases', () => {
  const { quantile } = metrics;
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([7], 0.9), 7);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  close(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9.1);
  assert.equal(quantile([1, 2, 3], 0), 1);
  assert.equal(quantile([1, 2, 3], 1), 3);
});

test('no captures: every metric is empty and insufficient, never invented', () => {
  const result = metrics.computeCaptureMetrics([]);
  assert.equal(result.captures, 0);
  assert.equal(result.truncated, false);
  assert.equal(result.min_samples, 5);
  assert.deepEqual(result.status_counts, { uploading: 0, queued: 0, previewing: 0, aligning: 0, training: 0, exporting: 0, ready: 0, failed: 0 });
  assert.equal(result.success_rate.value, null);
  assert.equal(result.success_rate.verdict, 'insufficient_data');
  for (const key of ['time_to_refined_ms', 'alignment_ratio', 'delivered_bytes']) {
    assert.deepEqual([result[key].samples, result[key].median, result[key].p90, result[key].verdict], [0, null, null, 'insufficient_data'], key);
  }
  for (const key of ['aligning_ms', 'training_ms']) {
    assert.equal(result[key].median, null);
    assert.equal(result[key].target, null);
    assert.equal(result[key].verdict, 'no_target', key);
  }
  assert.ok(!('time_to_preview_ms' in result), 'time to preview is not tracked, so it is omitted');
});

test('seeded rows: rates, medians, p90s and verdicts', () => {
  const rows = [
    finished(10, { alignment_ratio: 0.95, spz_bytes: 5 * MB, result_bytes: 30 * MB }),
    finished(12, { alignment_ratio: 0.9, spz_bytes: 6 * MB }),
    finished(14, { alignment_ratio: 1, spz_bytes: 7 * MB }),
    finished(16, { alignment_ratio: 0.85, result_bytes: 20 * MB }),
    finished(18, { alignment_ratio: 0.92, result_bytes: 20 * MB }),
    finished(30, { alignment_ratio: 0.97, spz_bytes: 8 * MB, result_bytes: 40 * MB }),
    // Failed in training: its aligning stage (4 min) and ratio count; it has no training span.
    row({ status: 'failed', queued_at: 0, aligning_at: 0, training_at: 4 * MIN, alignment_ratio: 0.5 }),
    row({ status: 'failed', queued_at: 0, aligning_at: 0 }),
    row({ status: 'queued', queued_at: 0 }),
    row({ status: 'uploading' }),
  ];
  const result = metrics.computeCaptureMetrics(rows);
  assert.equal(result.captures, 10);
  assert.deepEqual(result.status_counts, { uploading: 1, queued: 1, previewing: 0, aligning: 0, training: 0, exporting: 0, ready: 6, failed: 2 });
  assert.deepEqual(
    [result.success_rate.value, result.success_rate.ready, result.success_rate.failed, result.success_rate.samples, result.success_rate.verdict],
    [0.75, 6, 2, 8, 'not_met'],
  );
  assert.equal(result.success_rate.target.label, '≥ 80%');
  assert.match(result.success_rate.definition, /ready ÷ \(ready \+ failed\)/);
  const refined = result.time_to_refined_ms;
  assert.deepEqual([refined.samples, refined.median, refined.p90, refined.verdict], [6, 15 * MIN, 24 * MIN, 'met']);
  const aligning = result.aligning_ms;
  assert.equal(aligning.samples, 7);
  assert.equal(aligning.median, 2 * MIN);
  close(aligning.p90, 2.8 * MIN);
  assert.deepEqual([result.training_ms.samples, result.training_ms.median, result.training_ms.p90], [6, 11 * MIN, 20 * MIN]);
  const ratio = result.alignment_ratio;
  assert.deepEqual([ratio.samples, ratio.median, ratio.verdict], [7, 0.92, 'met']);
  // SPZ when present (5, 6, 7, 8 MB), else the PLY (20, 20 MB).
  const bytes = result.delivered_bytes;
  assert.deepEqual([bytes.samples, bytes.median, bytes.p90, bytes.verdict], [6, 7.5 * MB, 20 * MB, 'met']);
});

test('verdict boundaries and the minimum sample size', () => {
  const { computeCaptureMetrics } = metrics;
  const ready = (n, extra) => Array.from({ length: n }, () => finished(20, extra));
  // Exactly 20 min is not "< 20 min"; exactly 15 MB is not "< 15 MB".
  const atLimit = computeCaptureMetrics(ready(5, { spz_bytes: 15 * MB, alignment_ratio: 0.9 }));
  assert.equal(atLimit.time_to_refined_ms.verdict, 'not_met');
  assert.equal(atLimit.delivered_bytes.verdict, 'not_met');
  // Exactly 90% is "≥ 90%"; exactly 80% is "≥ 80%".
  assert.equal(atLimit.alignment_ratio.verdict, 'met');
  const eighty = computeCaptureMetrics([...ready(4), row({ status: 'failed' })]);
  assert.equal(eighty.success_rate.value, 0.8);
  assert.equal(eighty.success_rate.verdict, 'met');
  // Four samples are reported but not judged.
  const four = computeCaptureMetrics(ready(4, { spz_bytes: MB, alignment_ratio: 1 }));
  assert.equal(four.success_rate.value, 1);
  assert.equal(four.success_rate.verdict, 'insufficient_data');
  assert.equal(four.time_to_refined_ms.median, 20 * MIN);
  for (const key of ['time_to_refined_ms', 'alignment_ratio', 'delivered_bytes']) assert.equal(four[key].verdict, 'insufficient_data', key);
  const justUnder = computeCaptureMetrics(Array.from({ length: 5 }, () => finished(20, { ready_at: 20 * MIN - 1, spz_bytes: 15 * MB - 1 })));
  assert.equal(justUnder.time_to_refined_ms.verdict, 'met');
  assert.equal(justUnder.delivered_bytes.verdict, 'met');
});

test('bad inputs are skipped, not counted', () => {
  const result = metrics.computeCaptureMetrics([
    row({ queued_at: 10 * MIN, ready_at: 5 * MIN }), // clock ran backwards
    row({ queued_at: null, ready_at: 5 * MIN }), // missing start
    row({ status: 'failed', queued_at: 0, ready_at: MIN, alignment_ratio: 1.5 }), // a failed row never counts as refined; ratio out of range
    row({ alignment_ratio: -0.1, spz_bytes: 0, result_bytes: 0 }),
    row({ status: 'queued', spz_bytes: MB }), // only ready captures deliver bytes
    row({ aligning_at: 2 * MIN, training_at: MIN }),
  ]);
  assert.equal(result.time_to_refined_ms.samples, 0);
  assert.equal(result.alignment_ratio.samples, 0);
  assert.equal(result.delivered_bytes.samples, 0);
  assert.equal(result.aligning_ms.samples, 0);
  assert.equal(metrics.computeCaptureMetrics([], true).truncated, true);
});

test('?days= parsing', () => {
  const { parseMetricsDays } = metrics;
  assert.equal(parseMetricsDays(null), null);
  assert.equal(parseMetricsDays(''), null);
  assert.equal(parseMetricsDays('1'), 1);
  assert.equal(parseMetricsDays('30'), 30);
  assert.equal(parseMetricsDays('365'), 365);
  for (const bad of ['0', '366', '999', '1000', '-1', '1.5', 'abc', ' 7', '7d', '1e2']) assert.equal(parseMetricsDays(bad), undefined, bad);
});

test('formatters round down so a displayed value never contradicts its verdict', () => {
  const { formatDuration, formatMetricBytes, formatPercent } = metrics;
  assert.equal(formatDuration(42_900), '42 s');
  assert.equal(formatDuration(4 * MIN + 12_000), '4 min 12 s');
  assert.equal(formatDuration(20 * MIN), '20 min');
  assert.equal(formatDuration(20 * MIN - 1), '19 min 59 s');
  assert.equal(formatDuration(65 * MIN), '1 h 5 min');
  assert.equal(formatDuration(120 * MIN), '2 h');
  assert.equal(formatMetricBytes(512 * 1024), '512 KB');
  assert.equal(formatMetricBytes(15 * MB), '15.0 MB');
  assert.equal(formatMetricBytes(15 * MB - 1), '14.9 MB');
  assert.equal(formatMetricBytes(7.5 * MB), '7.5 MB');
  assert.equal(formatPercent(0.8), '80%');
  assert.equal(formatPercent(0.8999), '89.9%');
  assert.equal(formatPercent(0.935), '93.5%');
  assert.equal(formatPercent(1), '100%');
});

// ---- Route ----

const get = (path, owner, init = {}) =>
  mf.dispatchFetch(`http://localhost/api/${path}`, { ...init, headers: { ...(owner ? { 'oai-authenticated-user-email': owner } : {}), ...init.headers } });
const insert = (id, owner, status, created, values = {}) => {
  const columns = Object.keys(values);
  return db.prepare(`INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count${columns.map(c => `,${c}`).join('')}) VALUES (?,?,?,?,?,?,12${columns.map(() => ',?').join('')})`)
    .bind(id, owner, id, status, created, created, ...Object.values(values));
};
/** Stage columns for a ready capture queued at `t` that took `minutes`. */
const stages = (t, minutes) => ({ queued_at: t, aligning_at: t + MIN, training_at: t + 3 * MIN, exporting_at: t + (minutes - 1) * MIN, ready_at: t + minutes * MIN });

test('GET /api/metrics: auth, empty owner, method and path', async () => {
  assert.equal((await get('metrics')).status, 401);
  const empty = await get('metrics', 'metrics-empty@example.invalid');
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('cache-control'), 'no-store');
  const body = await empty.json();
  assert.equal(body.captures, 0);
  assert.equal(body.window_days, null);
  assert.equal(body.since, null);
  assert.equal(body.sample_limit, 1000);
  assert.equal(body.success_rate.value, null);
  assert.equal(body.success_rate.verdict, 'insufficient_data');
  assert.equal(body.time_to_refined_ms.median, null);
  assert.ok(Object.values(body.status_counts).every(count => count === 0));
  const post = await get('metrics', 'metrics-empty@example.invalid', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get('allow'), 'GET');
  assert.equal((await get('metrics/extra', 'metrics-empty@example.invalid')).status, 404);
});

test('GET /api/metrics: owner-scoped numbers on seeded rows, deleting excluded', async () => {
  const owner = 'metrics-owner@example.invalid';
  const t = Date.now() - 60 * MIN;
  await db.batch([
    insert('m-r1', owner, 'ready', t + 1, { ...stages(t, 10), alignment_ratio: 0.95, spz_bytes: 5 * MB, result_bytes: 30 * MB }),
    insert('m-r2', owner, 'ready', t + 2, { ...stages(t, 12), alignment_ratio: 0.9, spz_bytes: 6 * MB }),
    insert('m-r3', owner, 'ready', t + 3, { ...stages(t, 14), alignment_ratio: 1, spz_bytes: 7 * MB }),
    insert('m-r4', owner, 'ready', t + 4, { ...stages(t, 16), alignment_ratio: 0.85, result_bytes: 20 * MB }),
    insert('m-r5', owner, 'ready', t + 5, { ...stages(t, 18), alignment_ratio: 0.92, result_bytes: 20 * MB }),
    insert('m-r6', owner, 'ready', t + 6, { ...stages(t, 30), alignment_ratio: 0.97, spz_bytes: 8 * MB, result_bytes: 40 * MB }),
    insert('m-f1', owner, 'failed', t + 7, { queued_at: t, aligning_at: t, training_at: t + 4 * MIN, failed_at: t + 5 * MIN, alignment_ratio: 0.5, error: 'Training failed' }),
    insert('m-f2', owner, 'failed', t + 8, { queued_at: t, aligning_at: t, failed_at: t + MIN, error: 'Alignment failed' }),
    insert('m-q', owner, 'queued', t + 9, { queued_at: t }),
    insert('m-u', owner, 'uploading', t + 10),
    // A capture being deleted would drag every number down; it must not be read at all.
    insert('m-del', owner, 'deleting', t + 11, { ...stages(t, 200), alignment_ratio: 0.1, spz_bytes: 90 * MB }),
    // Another owner's captures never show up.
    ...Array.from({ length: 5 }, (_, i) => insert(`m-other-${i}`, 'metrics-other@example.invalid', 'failed', t + 20 + i, { alignment_ratio: 0.1 })),
  ]);
  const response = await get('metrics', owner);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.captures, 10);
  assert.equal(body.truncated, false);
  assert.deepEqual(body.status_counts, { uploading: 1, queued: 1, previewing: 0, aligning: 0, training: 0, exporting: 0, ready: 6, failed: 2 });
  assert.ok(!('deleting' in body.status_counts));
  assert.deepEqual([body.success_rate.value, body.success_rate.samples, body.success_rate.verdict], [0.75, 8, 'not_met']);
  assert.deepEqual([body.time_to_refined_ms.median, body.time_to_refined_ms.p90, body.time_to_refined_ms.verdict], [15 * MIN, 24 * MIN, 'met']);
  assert.equal(body.time_to_refined_ms.target.label, '< 20 min');
  assert.deepEqual([body.aligning_ms.samples, body.aligning_ms.median, body.aligning_ms.verdict], [7, 2 * MIN, 'no_target']);
  close(body.aligning_ms.p90, 2.8 * MIN);
  assert.deepEqual([body.training_ms.samples, body.training_ms.median, body.training_ms.p90], [6, 11 * MIN, 20 * MIN]);
  assert.deepEqual([body.alignment_ratio.samples, body.alignment_ratio.median, body.alignment_ratio.verdict], [7, 0.92, 'met']);
  assert.deepEqual([body.delivered_bytes.samples, body.delivered_bytes.median, body.delivered_bytes.p90, body.delivered_bytes.verdict], [6, 7.5 * MB, 20 * MB, 'met']);

  const other = await (await get('metrics', 'metrics-other@example.invalid')).json();
  assert.deepEqual([other.captures, other.success_rate.failed, other.success_rate.ready, other.success_rate.value], [5, 5, 0, 0]);
});

test('GET /api/metrics?days= windows on created_at and rejects bad values', async () => {
  const owner = 'metrics-window@example.invalid';
  const now = Date.now();
  const day = 24 * 60 * MIN;
  await db.batch([
    ...Array.from({ length: 3 }, (_, i) => insert(`w-new-${i}`, owner, 'ready', now - (i + 1) * day, stages(now - (i + 1) * day, 10))),
    insert('w-old-1', owner, 'failed', now - 100 * day),
    insert('w-old-2', owner, 'failed', now - 200 * day),
  ]);
  const all = await (await get('metrics', owner)).json();
  assert.deepEqual([all.captures, all.success_rate.ready, all.success_rate.failed], [5, 3, 2]);
  const month = await (await get('metrics?days=30', owner)).json();
  assert.equal(month.window_days, 30);
  assert.ok(month.since <= Date.now() - 30 * day + 1000 && month.since >= now - 30 * day - 60_000);
  assert.deepEqual([month.captures, month.success_rate.ready, month.success_rate.failed], [3, 3, 0]);
  const half = await (await get('metrics?days=150', owner)).json();
  assert.deepEqual([half.captures, half.success_rate.failed], [4, 1]);
  const year = await (await get('metrics?days=365', owner)).json();
  assert.equal(year.captures, 5);
  for (const bad of ['0', '366', 'abc', '1.5', '-3']) {
    const response = await get(`metrics?days=${bad}`, owner);
    assert.equal(response.status, 400, bad);
    assert.match((await response.json()).error, /1 to 365/);
  }
});

test('GET /api/metrics reads at most the latest 1000 captures and says so', async () => {
  const owner = 'metrics-bulk@example.invalid';
  // 1001 captures; the oldest (created_at 1) is the only failed one, so it must drop out.
  await db.prepare(`INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count)
    WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 1001)
    SELECT 'bulk-' || x, ?, 'Bulk', CASE WHEN x = 1 THEN 'failed' ELSE 'ready' END, x, x, 12 FROM seq`).bind(owner).run();
  const body = await (await get('metrics', owner)).json();
  assert.equal(body.captures, 1000);
  assert.equal(body.truncated, true);
  assert.deepEqual([body.status_counts.ready, body.status_counts.failed], [1000, 0]);
  // Ready rows with no stage timestamps (older captures) count toward success but have no durations.
  assert.equal(body.success_rate.value, 1);
  assert.equal(body.time_to_refined_ms.samples, 0);
});
