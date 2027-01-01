// S20 (spec §7.17): the operator status route, the cron heartbeat, and `npm run smoke:prod` run through a
// stand-in hosting gateway in front of the Worker (Miniflare, real D1 + R2).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { applyMigrations } from '../db/migrate.mjs';
import { CRON_MAX_AGE_S, smoke } from '../scripts/smoke-prod.mjs';

const token = 'isolated-test-worker-token-not-for-production';
const owner = 'status-owner@example.invalid';
const captureName = 'Private capture name';
const lease = 'lease-value-that-must-stay-private';
const MINUTE = 60_000;

let script, site;
const sites = [];
const newSite = async (bindings = { WORKER_TOKEN: token }) => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: '2026-01-01', d1Databases: ['DB'], r2Buckets: ['BUCKET'], bindings }));
  sites.push(mf);
  await applyMigrations(await mf.getD1Database('DB'));
  return mf;
};
const runCron = async mf => (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });

before(async () => {
  // Mirrors worker/index.ts: /api/* → handleApi, /s/* → handleSharePublic, the cron → handleScheduled.
  // Everything else stands in for the built app: the pages and the static file the gateway must let through.
  const file = path => JSON.stringify(readFileSync(path, 'utf8'));
  const result = await build({ stdin: { contents: `import { handleApi, handleScheduled } from "./worker/api.ts";
    import { handleSharePublic, isSharePath } from "./worker/share.ts";
    const app = {
      '/privacy': ['<!doctype html><script src="/_next/static/chunks/app-1a2b.js"></script><main><article class="legal"><h1>Privacy</h1></article></main>', 'text/html; charset=utf-8'],
      '/terms': ['<!doctype html><main><article class="legal"><h1>Terms</h1></article></main>', 'text/html; charset=utf-8'],
      '/third-party-notices.txt': [${file('public/third-party-notices.txt')}, 'text/plain; charset=utf-8'],
      '/favicon.svg': [${file('public/favicon.svg')}, 'image/svg+xml'],
      '/_next/static/chunks/app-1a2b.js': ['void 0', 'text/javascript'],
    };
    export default {
      fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname.startsWith('/api/')) return handleApi(request, env);
        if (isSharePath(url.pathname)) return handleSharePublic(request, env, async () => new Response('shared scene', { headers: { 'Content-Type': 'text/html' } }));
        const page = app[url.pathname];
        return page ? new Response(page[0], { headers: { 'Content-Type': page[1] } }) : new Response('Not found', { status: 404 });
      },
      scheduled(controller, env, ctx) { ctx.waitUntil(handleScheduled(env)); },
    };`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  script = result.outputFiles[0].text;
  site = await newSite();
});
after(async () => { await Promise.all(sites.map(mf => mf.dispose())); });

const status = (mf, headers = {}) => mf.dispatchFetch('http://localhost/api/worker/status', { headers });
const bearer = value => ({ authorization: `Bearer ${value}` });
const age = value => { assert.ok(Number.isFinite(value) && value >= 0, `an age in seconds, not ${value}`); return value; };
async function insert(db, id, state, { updated = Date.now(), queuedAt = null, failedAt = null, gc = 0, leased = null } = {}) {
  await db.prepare('INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,queued_at,failed_at,gc_pending,lease) VALUES (?,?,?,?,?,?,12,?,?,?,?)')
    .bind(id, owner, captureName, state, updated, updated, queuedAt, failedAt, gc, leased).run();
}

test('the status route takes only WORKER_TOKEN: 401 without it, 503 when the site has none', async () => {
  const mf = await newSite();
  assert.equal((await status(mf)).status, 401);
  assert.equal((await status(mf, bearer('a-different-token-of-the-same-sort-of-length'))).status, 401);
  assert.equal((await status(mf, { 'oai-authenticated-user-email': owner })).status, 401, 'an owner identity is not a worker token');
  assert.equal((await status(mf, bearer(token))).status, 200);
  const unconfigured = await newSite({});
  const refused = await status(unconfigured, bearer(token));
  assert.equal(refused.status, 503);
  assert.match((await refused.json()).error, /not configured/);
});

test('the status route reports counts and ages, nothing that names a capture or its owner, and writes nothing', async () => {
  const mf = await newSite();
  const db = await mf.getD1Database('DB');
  const now = Date.now();
  await insert(db, 'capture-id-uploading', 'uploading');
  await insert(db, 'capture-id-queued-old', 'queued', { updated: now - 3 * MINUTE, queuedAt: now - 2 * MINUTE });
  await insert(db, 'capture-id-queued-new', 'queued', { queuedAt: now - 10_000 });
  await insert(db, 'capture-id-training', 'training', { leased: lease, gc: 1 });
  await insert(db, 'capture-id-ready', 'ready');
  await insert(db, 'capture-id-ready-gc-gave-up', 'ready', { gc: 6 });
  await insert(db, 'capture-id-failed-recent', 'failed', { failedAt: now - 60 * MINUTE });
  await insert(db, 'capture-id-failed-old', 'failed', { failedAt: now - 25 * 60 * MINUTE, updated: now - 25 * 60 * MINUTE });
  // Deletions: objects left 20 minutes on (stuck) and 5 (not yet); a tombstone 80 minutes old (past the
  // hour's grace by more than 15 minutes: stuck) and one 30 minutes old (inside its grace).
  await insert(db, 'capture-id-deleting-stuck', 'deleting', { gc: 1, updated: now - 20 * MINUTE });
  await insert(db, 'capture-id-deleting-fresh', 'deleting', { gc: 1, updated: now - 5 * MINUTE });
  await insert(db, 'capture-id-tombstone-stuck', 'deleting', { updated: now - 80 * MINUTE });
  await insert(db, 'capture-id-tombstone', 'deleting', { updated: now - 30 * MINUTE });
  const before = await db.prepare('SELECT * FROM captures ORDER BY id').all();

  const response = await status(mf, bearer(token));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  const body = JSON.parse(text);
  for (const secret of [owner, captureName, 'capture-id-', lease, 'attempts/']) assert.ok(!text.includes(secret), `the status leaks ${secret}`);
  assert.deepEqual(Object.keys(body).sort(), ['captures', 'cron_run_age_s', 'failed_last_24h', 'gc_gave_up', 'oldest_queued_age_s', 'stuck_deletions', 'worker_seen_age_s']);
  assert.deepEqual(body.captures, { uploading: 1, queued: 2, previewing: 0, aligning: 0, training: 1, exporting: 0, ready: 2, failed: 2, deleting: 4 });
  assert.ok(body.oldest_queued_age_s >= 119 && body.oldest_queued_age_s <= 130, `queued_at, not updated_at: ${body.oldest_queued_age_s}`);
  assert.equal(body.stuck_deletions, 2);
  assert.equal(body.failed_last_24h, 1);
  assert.equal(body.gc_gave_up, 1);
  assert.equal(body.worker_seen_age_s, null);
  assert.equal(body.cron_run_age_s, null);

  assert.deepEqual((await db.prepare('SELECT * FROM captures ORDER BY id').all()).results, before.results, 'no claim, no lease, no sweep');
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM worker_health').first()).n, 0, 'no heartbeat');
  const health = await mf.dispatchFetch('http://localhost/api/health', { headers: { 'oai-authenticated-user-email': owner } });
  assert.equal((await health.json()).processor, false, 'a status probe never shows owners "Processor connected"');

  await (await mf.dispatchFetch('http://localhost/api/worker/claim', { method: 'POST', headers: bearer(token) })).body?.cancel();
  const afterClaim = await (await status(mf, bearer(token))).json();
  assert.ok(await db.prepare("SELECT 1 FROM worker_health WHERE id='gpu'").first(), 'a GPU worker call still records its heartbeat');
  assert.ok(age(afterClaim.worker_seen_age_s) <= 5);
  assert.equal(afterClaim.captures.queued, 1);
});

test('every cron run records itself, and nothing else does', async () => {
  const mf = await newSite();
  const db = await mf.getD1Database('DB');
  await runCron(mf);
  const first = await db.prepare("SELECT last_seen FROM worker_health WHERE id='cron'").first();
  assert.ok(first && Date.now() - first.last_seen < 5000);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM worker_health WHERE id!='cron'").first()).n, 0, 'the cron is not a GPU worker');
  await db.prepare("UPDATE worker_health SET last_seen=? WHERE id='cron'").bind(Date.now() - 30 * MINUTE).run();
  assert.ok(age((await (await status(mf, bearer(token))).json()).cron_run_age_s) >= 30 * 60);
  await runCron(mf);
  assert.ok(age((await (await status(mf, bearer(token))).json()).cron_run_age_s) <= 5);
});

// ---- npm run smoke:prod, through a stand-in for the hosting gateway --------------------------------------

/** The paths the gateway serves without sign-in (docs/DEPLOY.md); a trailing * matches a prefix. */
const ANONYMOUS = ['/s/*', '/privacy', '/terms', '/third-party-notices.txt', '/_next/static/*', '/favicon.svg'];
const matches = (path, patterns) => patterns.some(p => p.endsWith('*') ? path.startsWith(p.slice(0, -1)) : path === p);
/**
 * Lets through ANONYMOUS paths and, for service clients (any client, or only those sending `serviceHeader`),
 * `/api/worker/*`; redirects everything else to sign-in. Strips the identity header unless `strip` is false.
 * Answers a path matching an `answers` pattern itself with its `[status, type, body]`. Records each request it saw.
 */
async function startGateway(mf, { anonymous = ANONYMOUS, strip = true, serviceHeader = null, answers = {} } = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://gateway').pathname;
    seen.push({ method: req.method, path, headers: { ...req.headers } });
    const answer = Object.entries(answers).find(([pattern]) => matches(path, [pattern]))?.[1];
    if (answer) { res.writeHead(answer[0], { 'content-type': answer[1] }).end(answer[2]); return; }
    const service = path.startsWith('/api/worker/') && (!serviceHeader || req.headers[serviceHeader[0]] === serviceHeader[1]);
    if (!service && !matches(path, anonymous)) { res.writeHead(302, { location: 'https://gateway.invalid/sign-in' }).end(); return; }
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !['host', 'connection'].includes(name)));
    if (strip) delete headers['oai-authenticated-user-email'];
    const response = await mf.dispatchFetch(`https://site.invalid${req.url}`, { method: req.method, headers, redirect: 'manual' });
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, seen, close: () => new Promise(resolve => server.close(resolve)) };
}
const failed = results => results.filter(result => !result.ok).map(result => result.name);
const named = (results, text) => results.find(result => result.name.includes(text));


test('smoke:prod fails the cron check until a run is recorded, and when the last one is stale', async () => {
  const gateway = await startGateway(site);
  try {
    const none = await smoke(gateway.url, { token });
    assert.deepEqual(failed(none), [named(none, 'cron').name]);
    assert.match(named(none, 'cron').detail, /no cron run recorded/);
    const db = await site.getD1Database('DB');
    await db.prepare("INSERT INTO worker_health (id,last_seen) VALUES ('cron',?)").bind(Date.now() - (CRON_MAX_AGE_S + 60) * 1000).run();
    const stale = await smoke(gateway.url, { token });
    assert.deepEqual(failed(stale), [named(stale, 'cron').name]);
    assert.match(named(stale, 'cron').detail, /last run \d+ s ago/);
  } finally { await gateway.close(); }
});

test('smoke:prod passes a correctly configured site and sends nothing but GETs, writing nothing', async () => {
  await runCron(site);
  const db = await site.getD1Database('DB');
  const snapshot = async () => [(await db.prepare('SELECT * FROM worker_health ORDER BY id').all()).results, (await db.prepare('SELECT * FROM captures').all()).results,
    (await db.prepare('SELECT * FROM shares').all()).results];
  const before = await snapshot();
  const gateway = await startGateway(site);
  try {
    const results = await smoke(gateway.url, { token });
    assert.deepEqual(failed(results), []);
    assert.equal(results.length, 9);
    assert.ok(gateway.seen.every(request => request.method === 'GET'));
    assert.deepEqual(await snapshot(), before);
  } finally { await gateway.close(); }
});

test('smoke:prod fails exactly the check for each gateway rule that is missing', async () => {
  const cases = [
    // The gateway passes /api/* through without sign-in and keeps the forged identity header (F1).
    [{ anonymous: [...ANONYMOUS, '/api/*'], strip: false }, ['forged']],
    ...ANONYMOUS.map(path => [{ anonymous: ANONYMOUS.filter(p => p !== path) }, {
      '/s/*': ['share link'], '/privacy': ['/privacy', '/_next/static/'], '/terms': ['/terms'], '/third-party-notices.txt': ['notices'],
      '/_next/static/*': ['/_next/static/'], '/favicon.svg': ['favicon'] }[path]]),
    // No service access for the GPU worker's routes: they need it as much as the status check does.
    [{ serviceHeader: ['x-service-credential', 'granted'] }, ['/api/worker/status', 'cron']],
  ];
  for (const [rules, expected] of cases) {
    const gateway = await startGateway(site, rules);
    try {
      const results = await smoke(gateway.url, { token });
      assert.deepEqual(failed(results), expected.map(text => named(results, text).name), JSON.stringify(rules));
    } finally { await gateway.close(); }
  }
  // Stripped but anonymously reachable is still safe: the Worker refuses a request with no identity.
  const open = await startGateway(site, { anonymous: [...ANONYMOUS, '/api/*'] });
  try { assert.deepEqual(failed(await smoke(open.url, { token })), []); } finally { await open.close(); }
});

test('smoke:prod sends the gateway headers only with the status request, and names a token mismatch', async () => {
  const gateway = await startGateway(site, { serviceHeader: ['x-service-credential', 'granted'] });
  try {
    const results = await smoke(gateway.url, { token, gatewayHeaders: { 'X-Service-Credential': 'granted' } });
    assert.deepEqual(failed(results), []);
    assert.deepEqual(gateway.seen.filter(request => request.headers['x-service-credential']).map(request => request.path), ['/api/worker/status']);
    assert.deepEqual(gateway.seen.filter(request => request.headers.authorization).map(request => request.path), ['/api/worker/status']);
    const wrong = await smoke(gateway.url, { token: 'a-different-token-of-the-same-sort-of-length', gatewayHeaders: { 'X-Service-Credential': 'granted' } });
    assert.deepEqual(failed(wrong), [named(wrong, 'status').name, named(wrong, 'cron').name]);
    assert.match(named(wrong, 'status').detail, /HTTP 401: Unauthorized worker\. WORKER_TOKEN does not match/);
    const missing = await smoke(gateway.url, {});
    assert.match(named(missing, 'status').detail, /WORKER_TOKEN is not set/);
  } finally { await gateway.close(); }
});

test('the smoke:prod command exits 0, 1 or 2 and never prints the token or the gateway headers', async () => {
  await runCron(site);
  const gateway = await startGateway(site, { serviceHeader: ['x-service-credential', 'service-secret-value'] });
  const run = async (args, env) => {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, ['scripts/smoke-prod.mjs', ...args], { env: { PATH: process.env.PATH, ...env } });
      return { code: 0, output: stdout + stderr };
    } catch (error) { return { code: error.code, output: error.stdout + error.stderr }; }
  };
  try {
    const headers = JSON.stringify({ 'X-Service-Credential': 'service-secret-value' });
    const passed = await run([gateway.url], { WORKER_TOKEN: token, SPATIAL_GATEWAY_HEADERS: headers });
    assert.equal(passed.code, 0, passed.output);
    assert.match(passed.output, /All 9 checks passed/);
    const failedRun = await run([gateway.url], { WORKER_TOKEN: token });
    assert.equal(failedRun.code, 1);
    assert.match(failedRun.output, /FAIL {2}GET \/api\/worker\/status/);
    for (const { output } of [passed, failedRun]) {
      assert.ok(!output.includes(token) && !output.includes('service-secret-value'), output);
    }
    assert.equal((await run(['http://example.invalid'], { WORKER_TOKEN: token })).code, 2, 'no token over plain http');
    assert.equal((await run([], { WORKER_TOKEN: token })).code, 2);
    assert.equal((await run([gateway.url], { WORKER_TOKEN: token, SPATIAL_GATEWAY_HEADERS: 'not json' })).code, 2);
    for (const invalid of ['null', '[]', '{"x-test":1}', '{"authorization":"service-secret-value"}']) {
      const bad = await run(['--private', gateway.url], { WORKER_TOKEN: token, SPATIAL_GATEWAY_HEADERS: invalid });
      assert.equal(bad.code, 2);
      assert.ok(!bad.output.includes('service-secret-value'));
    }
    const privateGateway = await startGateway(site, {
      serviceHeader: ['x-service-credential', 'service-secret-value'],
      answers: Object.fromEntries(['/', '/api/health', ...ANONYMOUS].map(path => [path, [401, 'text/plain', 'Sign in']])),
    });
    try {
      const privateRun = await run(['--private', privateGateway.url], { WORKER_TOKEN: token, SPATIAL_GATEWAY_HEADERS: headers });
      assert.equal(privateRun.code, 0, privateRun.output);
      assert.match(privateRun.output, /Owner-private Sites check/);
      assert.match(privateRun.output, /All 11 checks passed/);
      assert.ok(!privateRun.output.includes(token) && !privateRun.output.includes('service-secret-value'));
      assert.equal((await run([privateGateway.url], { WORKER_TOKEN: token, SPATIAL_GATEWAY_HEADERS: headers })).code, 1);
    } finally { await privateGateway.close(); }
  } finally { await gateway.close(); }
});

const SIGN_IN = [200, 'text/html; charset=utf-8', '<!doctype html><title>Sign in</title><h1>Sign in to continue</h1><form method="post" action="/sign-in"><input name="email"></form>'];
for (const [name, rules, expected, detail] of [
  ['a server error on the forged request fails F1 as inconclusive', { answers: { '/api/captures': [500, 'text/plain', 'Internal Server Error'] } }, ['forged'], /^inconclusive, HTTP 500/],
  ['a 200 sign-in page on the forged request passes F1', { answers: { '/api/captures': SIGN_IN } }, []],
  ["the Worker's captures list on the forged request fails F1 as a leak", { anonymous: [...ANONYMOUS, '/api/*'], strip: false }, ['forged'], /^HTTP 200 with the Worker's captures list/],
  ['a 200 sign-in page in place of the static asset fails its check', { answers: { '/_next/static/*': SIGN_IN } }, ['/_next/static/']],
  ['a 200 sign-in page in place of /terms fails its check', { answers: { '/terms': SIGN_IN } }, ['/terms']],
]) {
  test(`smoke:prod: ${name}`, async () => {
    await runCron(site);
    const gateway = await startGateway(site, rules);
    try {
      const results = await smoke(gateway.url, { token });
      assert.deepEqual(failed(results), expected.map(text => named(results, text).name));
      if (detail) assert.match(named(results, expected[0]).detail, detail);
    } finally { await gateway.close(); }
  });
}
