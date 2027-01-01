// S8 (ADR-0010, spec §7.9): share links and embeds, against a real D1 + R2 in Miniflare.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { applyMigrations } from '../db/migrate.mjs';

const owner = 'share-owner@example.invalid';
const other = 'someone-else@example.invalid';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const plyBytes = Buffer.from('ply\nformat binary_little_endian 1.0\nelement vertex 0\nend_header\n');
const spzBytes = Buffer.from('fake-spz-bytes-for-tests');
const sha256 = text => createHash('sha256').update(text).digest('hex');

let script, mf, db, bucket;
// Mirrors worker/index.ts: /api/* → handleApi; /s/* → handleSharePublic, whose page renderer stands in
// for the vinext app route (it says which page it rendered and sets a header the handler must override).
const newMiniflare = bindings => new Miniflare(convertV4MiniflareOptions({ modules: true, script, compatibilityDate: '2026-01-01', d1Databases: ['DB'], r2Buckets: ['BUCKET'], bindings }));
before(async () => {
  const result = await build({ stdin: { contents: `import { handleApi, purgeDeletedCaptures } from "./worker/api.ts";
    import { handleSharePublic, isSharePath, newShareToken } from "./worker/share.ts";
    import { refuseFraming } from "./worker/framing.ts";
    // S18a: it also sets a loose policy of its own (the handler must replace it) and echoes the CSP of the
    // request it was handed, which is where vinext reads the script nonce from. S21: it echoes the capture
    // name header too.
    const renderPage = async request => new Response('<!doctype html><title>rendered</title>' + new URL(request.url).pathname,
      { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': 'public, max-age=600',
        'Content-Security-Policy': 'default-src *', 'X-Test-Request-CSP': request.headers.get('content-security-policy') ?? '',
        'X-Test-Request-Name': request.headers.get('x-share-name') ?? '' } });
    // S15, test-only stand-in for the Workers Rate Limiting binding, chosen by "x-test-limiter": "allow" lets
    // every key through, "deny:<ip>" refuses that key, "throw" fails like an outage. Keys seen are recorded.
    const limiterKeys = [];
    const stubLimiter = mode => ({ async limit({ key }) {
      limiterKeys.push(key);
      if (mode === 'throw') throw new Error('rate limiter unavailable');
      return { success: !(mode.startsWith('deny:') && key === mode.slice(5)) };
    } });
    export default { fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.pathname === '/__test/is-share-path') return Response.json(JSON.parse(url.searchParams.get('paths')).map(isSharePath));
      if (url.pathname === '/__test/tokens') return Response.json(Array.from({ length: 50 }, newShareToken));
      if (url.pathname === '/__test/purge') return purgeDeletedCaptures(env).then(removed => Response.json(removed)); // S7
      if (url.pathname === '/__test/limiter-keys') return Response.json(limiterKeys.splice(0)); // S15
      if (url.pathname.startsWith('/api/')) return handleApi(request, env, ctx);
      if (isSharePath(url.pathname)) {
        // workerd always fills in CF-Connecting-IP (127.0.0.1 locally); this test-only header removes it,
        // to stand in for a request that arrives without one.
        if (request.headers.has('x-test-drop-client-ip')) {
          request = new Request(request);
          request.headers.delete('cf-connecting-ip');
        }
        const limiter = request.headers.get('x-test-limiter'); // S15
        return handleSharePublic(request, limiter ? { ...env, SHARE_LIMITER: stubLimiter(limiter) } : env, renderPage);
      }
      // Stands in for the app router, wrapped like worker/index.ts wraps it: ?type, ?csp and ?xfo set the
      // response the "router" produced.
      const headers = { 'Content-Type': url.searchParams.get('type') ?? 'text/html; charset=utf-8' };
      if (url.searchParams.has('csp')) headers['Content-Security-Policy'] = url.searchParams.get('csp');
      if (url.searchParams.has('xfo')) headers['X-Frame-Options'] = url.searchParams.get('xfo');
      return refuseFraming(new Response('app', { status: 200, headers }));
    } };`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' });
  script = result.outputFiles[0].text;
  mf = newMiniflare({ SHARE_RATE_LIMIT: '100000' });
  db = await mf.getD1Database('DB');
  bucket = await mf.getR2Bucket('BUCKET');
  await applyMigrations(db);
});
after(async () => { await mf?.dispose(); });

const api = (path, { method = 'GET', body, as = owner, headers = {} } = {}) => mf.dispatchFetch(`http://localhost/api/${path}`, {
  method, headers: { 'oai-authenticated-user-email': as, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body && JSON.stringify(body),
});
const pub = (path, init = {}) => mf.dispatchFetch(`http://localhost${path}`, init);

/** A finished capture, written straight to D1 and R2 (the upload/worker flow is covered by api.test.mjs). */
async function readyCapture({ spz = true, as = owner, status = 'ready' } = {}) {
  const id = randomUUID();
  const resultKey = `${id}/attempts/a1/result.ply`;
  const spzKey = spz ? `${id}/attempts/a1/result.spz` : null;
  await db.prepare('INSERT INTO captures (id,owner,name,status,created_at,updated_at,image_count,uploaded_count,result_key,result_bytes,spz_key,spz_bytes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(id, as, 'Garden <wall>', status, Date.now(), Date.now(), 1, 1, resultKey, plyBytes.length, spzKey, spz ? spzBytes.length : null).run();
  await db.prepare("INSERT INTO images (id,capture_id,name,bytes,mime,uploaded,object_key) VALUES (?,?,?,?,?,1,?)").bind(`${id}-img`, id, 'secret-photo.png', png.length, 'image/png', `${id}/images/${id}-img`).run();
  await bucket.put(resultKey, plyBytes);
  if (spzKey) await bucket.put(spzKey, spzBytes);
  await bucket.put(`${id}/images/${id}-img`, png);
  return id;
}
async function createShare(id, body = {}, as = owner) {
  const response = await api(`captures/${id}/shares`, { method: 'POST', body, as });
  assert.equal(response.status, 201);
  return response.json();
}
const viewsOf = async shareId => (await db.prepare('SELECT views FROM shares WHERE id=?').bind(shareId).first()).views;

test('tokens are 128-bit base64url values and only their SHA-256 is stored', async () => {
  const tokens = await (await pub('/__test/tokens')).json();
  assert.equal(new Set(tokens).size, tokens.length);
  for (const token of tokens) assert.match(token, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(tokens.every(t => Buffer.from(t, 'base64url').length === 16));

  const id = await readyCapture();
  const { token, share, path } = await createShare(id);
  assert.equal(path, `/s/${token}`);
  const row = await db.prepare('SELECT * FROM shares WHERE id=?').bind(share.id).first();
  assert.equal(row.token_hash, sha256(token));
  assert.equal(row.capture_id, id);
  assert.equal(row.views, 0);
  assert.equal(row.allow_download, 0);
  assert.equal(row.revoked_at, null);
  for (const value of Object.values(row)) assert.ok(!String(value).includes(token), 'the token is never stored in clear');
  // The lookup uses the unique hash index.
  const plan = await db.prepare('EXPLAIN QUERY PLAN SELECT id FROM shares WHERE token_hash=?').bind('x').all();
  assert.ok(plan.results.some(r => /shares_token_hash_idx/.test(r.detail)), JSON.stringify(plan.results));
  await assert.rejects(db.prepare('INSERT INTO shares (id,capture_id,token_hash,created_at) VALUES (?,?,?,?)').bind('dup', id, row.token_hash, 1).run(), /UNIQUE/);
});

test('owner create, list, PATCH and revoke; the token is returned only once', async () => {
  const id = await readyCapture();
  const first = await createShare(id);
  const second = await createShare(id, { allow_download: true });
  assert.equal(first.share.allow_download, false);
  assert.equal(second.share.allow_download, true);
  const listed = await (await api(`captures/${id}/shares`)).json();
  assert.deepEqual(listed.shares.map(s => s.id).sort(), [first.share.id, second.share.id].sort());
  const listText = JSON.stringify(listed);
  for (const created of [first, second]) {
    assert.ok(!listText.includes(created.token), 'the list never contains a token');
    assert.ok(!listText.includes(sha256(created.token)), 'nor its hash');
  }
  assert.deepEqual(Object.keys(listed.shares[0]).sort(), ['allow_download', 'created_at', 'id', 'revoked_at', 'views']);

  assert.equal((await api(`captures/${id}/shares`, { method: 'POST', body: { allow_download: 'yes' } })).status, 400);
  assert.equal((await api(`captures/${id}/shares/${first.share.id}`, { method: 'PATCH', body: {} })).status, 400);
  assert.equal((await api(`captures/${id}/shares/no-such-link`, { method: 'PATCH', body: { allow_download: true } })).status, 404);
  const patched = await api(`captures/${id}/shares/${first.share.id}`, { method: 'PATCH', body: { allow_download: true } });
  assert.equal(patched.status, 200);
  assert.equal((await patched.json()).share.allow_download, true);

  const revoked = await api(`captures/${id}/shares/${first.share.id}/revoke`, { method: 'POST' });
  assert.equal(revoked.status, 200);
  const revokedAt = (await revoked.json()).share.revoked_at;
  assert.ok(revokedAt > 0);
  // Idempotent, and the first revocation time is kept.
  const again = await (await api(`captures/${id}/shares/${first.share.id}/revoke`, { method: 'POST' })).json();
  assert.equal(again.share.revoked_at, revokedAt);
  assert.equal((await api(`captures/${id}/shares/${first.share.id}`, { method: 'PATCH', body: { allow_download: false } })).status, 409);
  assert.equal((await api(`captures/${id}/shares/no-such-link/revoke`, { method: 'POST' })).status, 404);
  assert.equal((await api(`captures/${id}/shares/${first.share.id}`, { method: 'DELETE' })).status, 404);
  // Cross-site mutations are refused like every other owner mutation.
  assert.equal((await api(`captures/${id}/shares`, { method: 'POST', body: {}, headers: { origin: 'https://evil.invalid' } })).status, 403);
});

// S18a (audit F5): settings bodies are read under a 4 KB cap as they stream, so a body sent without a
// Content-Length (chunked) is refused once it passes the cap, without waiting for it to end.
test('share settings bodies are capped while they stream', async () => {
  const id = await readyCapture();
  const { share } = await createShare(id);
  const streamed = (path, method) => {
    let controller;
    const body = new ReadableStream({ start(c) { controller = c; } });
    const response = mf.dispatchFetch(`http://localhost/api/${path}`, { method, headers: { 'oai-authenticated-user-email': owner, 'content-type': 'application/json' }, body, duplex: 'half' });
    controller.enqueue(new TextEncoder().encode(`{"allow_download":true,"padding":"${'a'.repeat(5000)}`));
    return { response, end: () => { try { controller.close(); } catch { /* cancelled by the reader */ } } };
  };
  for (const [path, method] of [[`captures/${id}/shares`, 'POST'], [`captures/${id}/shares/${share.id}`, 'PATCH']]) {
    const held = streamed(path, method);
    const response = await Promise.race([held.response, new Promise(resolve => setTimeout(() => resolve(null), 5000))]);
    held.end();
    assert.ok(response, `${method} answered before the body ended`);
    assert.equal(response.status, 400, method);
    assert.equal((await response.json()).error, 'Invalid share settings.');
  }
  const listed = await (await api(`captures/${id}/shares`)).json();
  assert.deepEqual(listed.shares.map(s => [s.id, s.allow_download]), [[share.id, false]], 'nothing was created or changed');
});

test('only a ready capture can be shared, and active links are capped', async () => {
  const queued = await readyCapture({ status: 'queued' });
  assert.equal((await api(`captures/${queued}/shares`, { method: 'POST', body: {} })).status, 409);
  const id = await readyCapture();
  const created = [];
  for (let i = 0; i < 20; i++) created.push(await createShare(id));
  const capped = await api(`captures/${id}/shares`, { method: 'POST', body: {} });
  assert.equal(capped.status, 409);
  assert.match((await capped.json()).error, /at most 20 active links/);
  await api(`captures/${id}/shares/${created[0].share.id}/revoke`, { method: 'POST' });
  assert.equal((await api(`captures/${id}/shares`, { method: 'POST', body: {} })).status, 201);
});

test('concurrent creates cannot exceed the active-link cap (the cap is in the INSERT)', async () => {
  const id = await readyCapture();
  const statuses = await Promise.all(Array.from({ length: 25 }, () => api(`captures/${id}/shares`, { method: 'POST', body: {} }).then(r => r.status)));
  assert.equal(statuses.filter(s => s === 201).length, 20);
  assert.equal(statuses.filter(s => s === 409).length, 5);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM shares WHERE capture_id=? AND revoked_at IS NULL').bind(id).first()).n, 20);
});

test('another owner cannot list, create, change or revoke links', async () => {
  const id = await readyCapture();
  const { share, token } = await createShare(id);
  assert.equal((await api(`captures/${id}/shares`, { as: other })).status, 404);
  assert.equal((await api(`captures/${id}/shares`, { method: 'POST', body: {}, as: other })).status, 404);
  assert.equal((await api(`captures/${id}/shares/${share.id}`, { method: 'PATCH', body: { allow_download: true }, as: other })).status, 404);
  assert.equal((await api(`captures/${id}/shares/${share.id}/revoke`, { method: 'POST', as: other })).status, 404);
  assert.equal((await db.prepare('SELECT revoked_at, allow_download FROM shares WHERE id=?').bind(share.id).first()).revoked_at, null);
  // A link id from one capture cannot be acted on through another capture of the same owner.
  const mine = await readyCapture();
  assert.equal((await api(`captures/${mine}/shares/${share.id}/revoke`, { method: 'POST' })).status, 404);
  assert.equal((await pub(`/s/${token}/info`)).status, 200);
  // Unauthenticated owner routes are 401.
  assert.equal((await mf.dispatchFetch(`http://localhost/api/captures/${id}/shares`)).status, 401);
});

/**
 * S18a (audit F12): a share page is a real policy, not just framing. Scripts run only from this origin or with
 * the response's nonce (plus WebAssembly compilation for the viewer), and the renderer is handed the same
 * policy so vinext can put the nonce on the scripts it emits. The renderer's own policy never survives.
 */
function assertPagePolicy(response, framing) {
  const policy = response.headers.get('content-security-policy');
  const directives = Object.fromEntries(policy.split(';').map(d => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
  assert.deepEqual(directives['default-src'], ["'self'"]);
  assert.equal(directives['script-src'].length, 3, policy);
  assert.deepEqual(directives['script-src'].filter(v => !v.startsWith("'nonce-")), ["'self'", "'wasm-unsafe-eval'"]);
  assert.match(directives['script-src'].find(v => v.startsWith("'nonce-")), /^'nonce-[A-Za-z0-9+/]{22}=='$/);
  assert.deepEqual(directives['object-src'], ["'none'"]);
  assert.deepEqual(directives['base-uri'], ["'none'"]);
  assert.deepEqual(directives['form-action'], ["'none'"]);
  assert.ok(directives['worker-src'].includes('blob:'), 'the viewer starts its workers from blob: URLs');
  assert.equal(policy.endsWith(framing), true, policy);
  assert.doesNotMatch(policy, /'unsafe-eval'|default-src \*/);
  assert.doesNotMatch(directives['script-src'].join(' '), /unsafe-inline/);
  assert.equal(response.headers.get('x-test-request-csp'), policy, 'the renderer was handed the same policy');
}

test('public page and embed: framing, caching and headers', async () => {
  const id = await readyCapture();
  const { token } = await createShare(id);
  const page = await pub(`/s/${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), new RegExp(`rendered</title>/s/${token}$`));
  assertPagePolicy(page, "frame-ancestors 'none'");
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
  const embed = await pub(`/s/${token}/embed`);
  assert.equal(embed.status, 200);
  assertPagePolicy(embed, 'frame-ancestors *');
  assert.equal(embed.headers.get('x-frame-options'), null);
  assert.equal(embed.headers.get('cache-control'), 'no-store');
  // A fresh nonce per response.
  const nonce = response => response.headers.get('content-security-policy').match(/'nonce-([^']+)'/)[1];
  assert.notEqual(nonce(page), nonce(await pub(`/s/${token}`)));
  // Data routes are never documents.
  const info = await pub(`/s/${token}/info`);
  assert.equal(info.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'; sandbox");
  assert.equal(info.headers.get('cache-control'), 'no-store');
  assert.equal((await pub(`/s/${token}`, { method: 'POST' })).status, 405);
});

test('S21: the page and embed are handed the capture name from the database, never the client', async () => {
  const id = await readyCapture();
  const { token, share } = await createShare(id);
  const nameSent = async (path, init) => decodeURIComponent((await pub(path, init)).headers.get('x-test-request-name'));
  assert.equal(await nameSent(`/s/${token}`), 'Garden <wall>');
  assert.equal(await nameSent(`/s/${token}/embed`, { headers: { 'x-share-name': 'Forged%20name' } }), 'Garden <wall>');
  // Loads that are not counted read the name through the other query.
  assert.equal(await nameSent(`/s/${token}`, { headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0' } }), 'Garden <wall>');
  assert.equal(await nameSent(`/s/${token}`, { method: 'HEAD' }), 'Garden <wall>');
  assert.equal(await viewsOf(share.id), 2);
  const renamed = 'Café № 5 / "north" 100% ☕';
  await db.prepare('UPDATE captures SET name=? WHERE id=?').bind(renamed, id).run();
  assert.equal(await nameSent(`/s/${token}`), renamed);
  assert.equal(await nameSent(`/s/${token}`, { headers: { purpose: 'prefetch' } }), renamed);
});

test('S21: share error pages are branded, run no script and style only under their nonce', async () => {
  const id = await readyCapture();
  const { token, share } = await createShare(id);
  await api(`captures/${id}/shares/${share.id}/revoke`, { method: 'POST' });
  const unknown = Buffer.alloc(16, 9).toString('base64url');
  const nonces = new Set();
  for (const path of [`/s/${token}`, `/s/${token}/embed`, `/s/${unknown}`, '/s/not-a-token', '/s/x/y/z']) {
    const response = await pub(path);
    assert.equal(response.status, 404, path);
    const policy = response.headers.get('content-security-policy');
    const html = await response.text();
    const nonce = policy.match(/style-src 'nonce-([^']+)'/)?.[1];
    assert.ok(nonce, `${path}: ${policy}`);
    nonces.add(nonce);
    assert.match(policy, /^default-src 'none'; style-src 'nonce-[^']+'; base-uri 'none'; form-action 'none'; frame-ancestors /, path);
    assert.doesNotMatch(policy, /unsafe-inline|script-src/, path);
    assert.ok(html.includes(`<style nonce="${nonce}">`), path);
    assert.doesNotMatch(html, /<script|\sstyle=|\son[a-z]+=/i, path);
    assert.match(html, /^<!doctype html><html lang="en">/, path);
    assert.match(html, /<title>This link is not available · Spatial Camera<\/title>/, path);
    assert.match(html, /<main><h1>This link is not available<\/h1><p>It may have been revoked/, path);
    const embed = path.endsWith('/embed');
    assert.equal(html.includes('<a class="brand" href="/">'), !embed, `${path}: the page links home, the embed does not`);
    assert.equal(html.includes('<a href="/privacy">Privacy</a><a href="/terms">Terms</a>'), !embed, `${path}: legal links`);
    assert.equal(response.headers.get('x-frame-options'), embed ? null : 'DENY', path);
  }
  assert.equal(nonces.size, 5, 'a fresh nonce per response');
});

test('the scene is the SPZ (or the PLY only without one), revalidated by ETag; photos are unreachable', async () => {
  const id = await readyCapture();
  const { token, share } = await createShare(id);
  const info = await (await pub(`/s/${token}/info`)).json();
  assert.deepEqual(info, { name: 'Garden <wall>', format: 'spz', scene_bytes: spzBytes.length, lod_bytes: null, download: false, download_bytes: null });
  const infoText = JSON.stringify(info);
  for (const secret of [id, owner, share.id, 'secret-photo', 'attempts']) assert.ok(!infoText.includes(secret), `info leaks ${secret}`);

  const scene = await pub(`/s/${token}/scene`);
  assert.equal(scene.status, 200);
  assert.deepEqual(Buffer.from(await scene.arrayBuffer()), spzBytes);
  assert.equal(scene.headers.get('x-splat-format'), 'spz');
  assert.equal(scene.headers.get('cache-control'), 'private, no-cache');
  const etag = scene.headers.get('etag');
  assert.ok(etag);
  const cached = await pub(`/s/${token}/scene`, { headers: { 'if-none-match': etag } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);

  // Nothing else is reachable through a link: not the photos, not the PLY by key, not owner routes.
  for (const path of [`/s/${token}/research.zip`, `/s/${token}/report.json`, `/s/${token}/images`, `/s/${token}/images/${id}-img`, `/s/${token}/result.ply`, `/s/${token}/scene/x`, `/s/${token}/download`, `/s/${token}/embed/x`, `/s/${token}.rsc`, `/s/${token}/info.json`]) {
    const response = await pub(path);
    assert.equal(response.status, 404, path);
    const body = Buffer.from(await response.arrayBuffer());
    assert.ok(!body.equals(png) && !body.equals(plyBytes), `${path} served bytes`);
  }
});

// S12 (ADR-0007, spec §7.13): the coarse LOD is served through a link like the scene, and only while it is live.
test('a published coarse LOD is served at /scene?lod=0, revalidated by ETag, and dies with the link', async () => {
  const id = await readyCapture();
  const lodKey = `${id}/attempts/a1/lod.${randomUUID()}.spz`;
  const lodBytes = Buffer.from('fake-coarse-lod-bytes');
  await bucket.put(lodKey, lodBytes);
  await db.prepare('UPDATE captures SET lod_key=?,lod_bytes=? WHERE id=?').bind(lodKey, lodBytes.length, id).run();
  const { token, share } = await createShare(id);
  const info = await (await pub(`/s/${token}/info`)).json();
  assert.equal(info.lod_bytes, lodBytes.length);
  assert.equal(info.scene_bytes, spzBytes.length);
  assert.ok(!JSON.stringify(info).includes('lod.'), 'info never names the key');

  const coarse = await pub(`/s/${token}/scene?lod=0`);
  assert.equal(coarse.status, 200);
  assert.equal(coarse.headers.get('content-type'), 'application/x-spz');
  assert.equal(coarse.headers.get('x-splat-format'), 'spz');
  assert.equal(coarse.headers.get('cache-control'), 'private, no-cache');
  assert.deepEqual(Buffer.from(await coarse.arrayBuffer()), lodBytes);
  const etag = coarse.headers.get('etag');
  assert.ok(etag);
  assert.equal((await pub(`/s/${token}/scene?lod=0`, { headers: { 'if-none-match': etag } })).status, 304);
  assert.deepEqual(Buffer.from(await (await pub(`/s/${token}/scene`)).arrayBuffer()), spzBytes, 'the full scene is unchanged');
  for (const level of ['1', '', 'x']) assert.equal((await pub(`/s/${token}/scene?lod=${level}`)).status, 404, `lod=${level}`);

  // A capture without a LOD, or one no longer ready, has none to serve.
  const plain = await createShare(await readyCapture());
  assert.equal((await (await pub(`/s/${plain.token}/info`)).json()).lod_bytes, null);
  assert.equal((await pub(`/s/${plain.token}/scene?lod=0`)).status, 404);
  await db.prepare("UPDATE captures SET status='queued' WHERE id=?").bind(id).run();
  assert.equal((await pub(`/s/${token}/scene?lod=0`)).status, 404);
  await db.prepare("UPDATE captures SET status='ready' WHERE id=?").bind(id).run();
  assert.equal((await pub(`/s/${token}/scene?lod=0`)).status, 200);

  // Revoking the link ends it at once, even for a client holding the ETag.
  assert.equal((await api(`captures/${id}/shares/${share.id}/revoke`, { method: 'POST' })).status, 200);
  assert.equal((await pub(`/s/${token}/scene?lod=0`)).status, 404);
  assert.equal((await pub(`/s/${token}/scene?lod=0`, { headers: { 'if-none-match': etag } })).status, 404);
  assert.equal((await pub(`/s/${token}/info`)).status, 404);
});

test('the PLY download is served only with the owner opt-in', async () => {
  const id = await readyCapture();
  const { token, share } = await createShare(id);
  assert.equal((await pub(`/s/${token}/download`)).status, 404);
  await api(`captures/${id}/shares/${share.id}`, { method: 'PATCH', body: { allow_download: true } });
  const info = await (await pub(`/s/${token}/info`)).json();
  assert.equal(info.download, true);
  assert.equal(info.download_bytes, plyBytes.length);
  const download = await pub(`/s/${token}/download`);
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), plyBytes);
  assert.equal(download.headers.get('content-disposition'), 'attachment; filename="Garden wall.ply"');
  assert.equal(download.headers.get('cache-control'), 'private, no-store');
  await api(`captures/${id}/shares/${share.id}`, { method: 'PATCH', body: { allow_download: false } });
  assert.equal((await pub(`/s/${token}/download`)).status, 404);

  // S18a (audit F7): without an SPZ the PLY would be the scene itself, so a link without the opt-in serves no
  // scene at all. Viewing means the browser downloads the scene, so serving the PLY to view is serving it.
  const plyOnly = await readyCapture({ spz: false });
  const lodKey = `${plyOnly}/attempts/a1/lod.${randomUUID()}.spz`;
  await bucket.put(lodKey, Buffer.from('fake-coarse-lod-bytes'));
  await db.prepare('UPDATE captures SET lod_key=?,lod_bytes=? WHERE id=?').bind(lodKey, 21, plyOnly).run();
  const link = await createShare(plyOnly);
  assert.deepEqual(await (await pub(`/s/${link.token}/info`)).json(),
    { name: 'Garden <wall>', format: null, scene_bytes: null, lod_bytes: null, download: false, download_bytes: null });
  for (const path of [`/s/${link.token}/scene`, `/s/${link.token}/scene?lod=0`, `/s/${link.token}/download`]) {
    const response = await pub(path);
    assert.equal(response.status, 404, path);
    assert.ok(!Buffer.from(await response.arrayBuffer()).equals(plyBytes), `${path} served the PLY`);
  }
  // With the opt-in, the PLY is both the scene and the download.
  await api(`captures/${plyOnly}/shares/${link.share.id}`, { method: 'PATCH', body: { allow_download: true } });
  const scene = await pub(`/s/${link.token}/scene`);
  assert.equal(scene.status, 200);
  assert.equal(scene.headers.get('x-splat-format'), 'ply');
  assert.deepEqual(Buffer.from(await scene.arrayBuffer()), plyBytes);
  const opened = await (await pub(`/s/${link.token}/info`)).json();
  assert.equal(opened.format, 'ply');
  assert.equal(opened.scene_bytes, plyBytes.length);
  assert.equal(opened.lod_bytes, 21);
  assert.equal((await pub(`/s/${link.token}/download`)).status, 200);
});

// S13 (spec §7.14): the capture's alignment checkpoint is the worker's, never a share's.
test('a shared capture never exposes its alignment checkpoint', async () => {
  const id = await readyCapture();
  const checkpointKey = `${id}/checkpoints/alignment.${randomUUID()}.tar.gz`;
  const checkpoint = Buffer.from('checkpoint-bytes-for-tests');
  await bucket.put(checkpointKey, checkpoint);
  await db.prepare('UPDATE captures SET checkpoint_key=?,checkpoint_bytes=?,checkpoint_backend=?,checkpoint_version=?,checkpoint_inputs=? WHERE id=?')
    .bind(checkpointKey, checkpoint.length, 'brush', 'mac-colmap-1', 'a'.repeat(64), id).run();
  const { token } = await createShare(id, { allow_download: true });
  const infoText = JSON.stringify(await (await pub(`/s/${token}/info`)).json());
  for (const secret of ['checkpoint', 'alignment', 'mac-colmap']) assert.ok(!infoText.includes(secret), `info leaks ${secret}`);
  for (const path of [`/s/${token}/checkpoint`, `/s/${token}/info/checkpoint`, `/s/${token}/scene/checkpoint`]) {
    const response = await pub(path);
    assert.equal(response.status, 404, path);
    assert.ok(!Buffer.from(await response.arrayBuffer()).equals(checkpoint), `${path} served the checkpoint`);
  }
  for (const path of [`/s/${token}/scene`, `/s/${token}/download`]) {
    assert.ok(!Buffer.from(await (await pub(path)).arrayBuffer()).equals(checkpoint), `${path} served the checkpoint`);
  }
});

test('revoked, unknown, malformed and non-ready links are 404 on every route, immediately', async () => {
  const id = await readyCapture();
  const { token, share } = await createShare(id, { allow_download: true });
  const etag = (await pub(`/s/${token}/scene`)).headers.get('etag');
  assert.equal((await pub(`/s/${token}`)).status, 200);
  await api(`captures/${id}/shares/${share.id}/revoke`, { method: 'POST' });
  const routes = t => [`/s/${t}`, `/s/${t}/embed`, `/s/${t}/info`, `/s/${t}/scene`, `/s/${t}/download`];
  for (const path of routes(token)) assert.equal((await pub(path)).status, 404, path);
  // A browser revalidating its cached copy is refused too.
  assert.equal((await pub(`/s/${token}/scene`, { headers: { 'if-none-match': etag } })).status, 404);
  const page = await pub(`/s/${token}`);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await page.text(), /rendered/);
  // Only the embed's 404 may be framed (it shows inside the host page); the page's refuses framing.
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const embed404 = await pub(`/s/${token}/embed`);
  assert.match(embed404.headers.get('content-security-policy'), /frame-ancestors \*/);
  assert.equal(embed404.headers.get('x-frame-options'), null);

  const unknown = Buffer.alloc(16, 7).toString('base64url');
  for (const path of [...routes(unknown), '/s/not-a-token', '/s/', '/s', `/s/${token}x`]) assert.equal((await pub(path)).status, 404, path);

  // A capture that is not ready (resubmitted, failed, or being deleted) is not served, then is again.
  const other = await readyCapture();
  const live = await createShare(other, { allow_download: true });
  for (const status of ['queued', 'failed', 'deleting']) {
    await db.prepare('UPDATE captures SET status=? WHERE id=?').bind(status, other).run();
    for (const path of routes(live.token)) assert.equal((await pub(path)).status, 404, `${status} ${path}`);
  }
  await db.prepare("UPDATE captures SET status='ready' WHERE id=?").bind(other).run();
  assert.equal((await pub(`/s/${live.token}/scene`)).status, 200);
  assert.equal(await viewsOf(live.share.id), 0, 'refused page loads do not count');
});

test('views count GET page and embed loads only', async () => {
  const id = await readyCapture();
  const { token, share } = await createShare(id);
  await pub(`/s/${token}`);
  await pub(`/s/${token}`);
  await pub(`/s/${token}/embed`);
  assert.equal(await viewsOf(share.id), 3);
  assert.equal((await pub(`/s/${token}`, { method: 'HEAD' })).status, 200);
  assert.equal((await pub(`/s/${token}`, { headers: { 'sec-purpose': 'prefetch' } })).status, 200);
  assert.equal((await pub(`/s/${token}`, { headers: { purpose: 'prefetch' } })).status, 200);
  assert.equal((await pub(`/s/${token}`, { headers: { 'next-router-prefetch': '1' } })).status, 200);
  // Link previews and crawlers are served but not counted.
  for (const ua of ['Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)', 'facebookexternalhit/1.1', 'Mozilla/5.0 (compatible; Googlebot/2.1)', 'WhatsApp/2.23']) {
    assert.equal((await pub(`/s/${token}/embed`, { headers: { 'user-agent': ua } })).status, 200, ua);
  }
  await pub(`/s/${token}/info`);
  await pub(`/s/${token}/scene`);
  assert.equal(await viewsOf(share.id), 3);
  const listed = await (await api(`captures/${id}/shares`)).json();
  assert.equal(listed.shares[0].views, 3);
});

test('deleting a capture cascades to its links (D1 enforces the foreign key)', async () => {
  const id = await readyCapture();
  const { token } = await createShare(id);
  await createShare(id);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM shares WHERE capture_id=?').bind(id).first()).n, 2);
  await assert.rejects(db.prepare('INSERT INTO shares (id,capture_id,token_hash,created_at) VALUES (?,?,?,?)').bind(randomUUID(), 'no-such-capture', sha256(randomUUID()), 1).run(), /FOREIGN KEY/);
  await db.prepare('DELETE FROM captures WHERE id=?').bind(id).run();
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM shares WHERE capture_id=?').bind(id).first()).n, 0);
  assert.equal((await pub(`/s/${token}/info`)).status, 404);
});

// S7: the owner's DELETE (spec §7.10) ends every link at once; the purge then removes the rows.
test('an owner DELETE ends its links at once, and the purge removes them with the capture', async () => {
  const id = await readyCapture();
  const { token } = await createShare(id, { allow_download: true });
  await createShare(id);
  const routes = t => [`/s/${t}`, `/s/${t}/embed`, `/s/${t}/info`, `/s/${t}/scene`, `/s/${t}/download`];
  for (const path of routes(token)) assert.equal((await pub(path)).status, 200, path);
  assert.equal((await api(`captures/${id}`, { method: 'DELETE' })).status, 200);
  for (const path of routes(token)) assert.equal((await pub(path)).status, 404, path);
  assert.equal((await api(`captures/${id}/shares`)).status, 404, "the owner's list is gone too");
  // Past the grace window, the purge empties the prefix and deletes the row; the FK takes the links.
  await db.prepare("UPDATE captures SET updated_at=? WHERE id=? AND status='deleting'").bind(Date.now() - 61 * 60_000, id).run();
  for (let run = 0; run < 3 && (await db.prepare('SELECT COUNT(*) AS n FROM captures WHERE id=?').bind(id).first()).n; run++) {
    await (await pub('/__test/purge')).json();
  }
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM captures WHERE id=?').bind(id).first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM shares WHERE capture_id=?').bind(id).first()).n, 0);
  assert.equal((await bucket.list({ prefix: `${id}/` })).objects.length, 0);
});

test('every spelling of /s is routed through the token check', async () => {
  const paths = ['/s', '/s/', '/s/abc', '/S/abc', '/%73/abc', '/%53/abc', '//s/abc', '/s%2fabc', '/sx', '/studio', '/api/s', '/', '/%E0%A4%A'];
  const result = await (await pub(`/__test/is-share-path?paths=${encodeURIComponent(JSON.stringify(paths))}`)).json();
  assert.deepEqual(result, [true, true, true, true, true, true, true, true, false, false, false, false, false]);
  // Variants the app router could fold into /s/:token never render the page.
  const { token } = await createShare(await readyCapture());
  for (const path of [`/S/${token}`, `/%73/${token}`, `//s/${token}`]) assert.equal((await pub(path)).status, 404, path);
});

test('the public rate limiter trips per client, before any lookup', async () => {
  const limited = newMiniflare({ SHARE_RATE_LIMIT: '3' });
  try {
    await applyMigrations(await limited.getD1Database('DB'));
    const hit = ip => limited.dispatchFetch('http://localhost/s/unknown-token/info', { headers: { 'cf-connecting-ip': ip } });
    for (let i = 0; i < 3; i++) assert.equal((await hit('203.0.113.7')).status, 404);
    const tripped = await hit('203.0.113.7');
    assert.equal(tripped.status, 429);
    assert.ok(Number(tripped.headers.get('retry-after')) >= 1);
    assert.equal(tripped.headers.get('cache-control'), 'no-store');
    // Another client has its own budget.
    assert.equal((await hit('198.51.100.9')).status, 404);
    // Requests without CF-Connecting-IP (never the case behind Cloudflare's edge) are not pooled into one
    // bucket that a single client could exhaust for everyone: they are not limited at all.
    for (let i = 0; i < 6; i++) assert.equal((await limited.dispatchFetch('http://localhost/s/unknown-token/info', { headers: { 'x-test-drop-client-ip': '1' } })).status, 404);
  } finally { await limited.dispose(); }
});

test('S15: a SHARE_LIMITER binding decides when bound, keyed by client IP; a failing one falls back', async () => {
  // A tiny per-isolate budget, so any request the per-isolate limiter counted would show.
  const limited = newMiniflare({ SHARE_RATE_LIMIT: '3' });
  try {
    await applyMigrations(await limited.getD1Database('DB'));
    const hit = (ip, mode) => limited.dispatchFetch('http://localhost/s/unknown-token/info', { headers: { 'cf-connecting-ip': ip, 'x-test-limiter': mode } });
    const keys = async () => (await limited.dispatchFetch('http://localhost/__test/limiter-keys')).json();
    // Allowed: the request goes on to the token lookup (unknown token → 404), well past the per-isolate budget.
    for (let i = 0; i < 6; i++) assert.equal((await hit('203.0.113.20', 'allow')).status, 404);
    assert.deepEqual(await keys(), Array(6).fill('203.0.113.20'));
    // Limited: 429 before any lookup, with the binding's period as Retry-After.
    const denied = await hit('203.0.113.21', 'deny:203.0.113.21');
    assert.equal(denied.status, 429);
    assert.equal(denied.headers.get('retry-after'), '60');
    assert.equal(denied.headers.get('cache-control'), 'no-store');
    assert.equal((await hit('198.51.100.21', 'deny:203.0.113.21')).status, 404);
    assert.deepEqual(await keys(), ['203.0.113.21', '198.51.100.21']);
    // No client IP: nothing to key on, so the binding is not asked and nothing is limited.
    const anonymous = await limited.dispatchFetch('http://localhost/s/unknown-token/info', { headers: { 'x-test-drop-client-ip': '1', 'x-test-limiter': 'deny:' } });
    assert.equal(anonymous.status, 404);
    assert.deepEqual(await keys(), []);
    // Throwing: fail open to the per-isolate limiter (3 per minute here), not to "no limit" or to 500s.
    for (let i = 0; i < 3; i++) assert.equal((await hit('203.0.113.22', 'throw')).status, 404);
    const fallback = await hit('203.0.113.22', 'throw');
    assert.equal(fallback.status, 429);
    assert.ok(Number(fallback.headers.get('retry-after')) >= 1);
    assert.equal((await keys()).length, 4);
  } finally { await limited.dispose(); }
});

test('a failing database answers 503 with no-store: HTML on page routes, JSON on data routes', async () => {
  // No migrations: every share query fails with "no such table".
  const broken = newMiniflare({ SHARE_RATE_LIMIT: '100000' });
  try {
    const token = Buffer.alloc(16, 3).toString('base64url');
    for (const [path, kind, framing] of [[`/s/${token}`, 'html', "frame-ancestors 'none'"], [`/s/${token}/embed`, 'html', 'frame-ancestors *'], [`/s/${token}/info`, 'json'], [`/s/${token}/scene`, 'json']]) {
      const response = await broken.dispatchFetch(`http://localhost${path}`);
      assert.equal(response.status, 503, path);
      assert.equal(response.headers.get('cache-control'), 'no-store', path);
      assert.ok(response.headers.get('retry-after'), path);
      const body = await response.text();
      assert.doesNotMatch(body, /no such table|SQLITE|at .*\.ts/i, `${path} leaks the error`);
      if (kind === 'html') {
        assert.match(response.headers.get('content-type'), /text\/html/, path);
        assert.match(response.headers.get('content-security-policy'), new RegExp(framing.replace('*', '\\*')), path);
      } else assert.equal(JSON.parse(body).error, 'Sharing is not available right now.');
    }
  } finally { await broken.dispose(); }
});

test('a failed If-Match on the scene is 412, not 304', async () => {
  const { token } = await createShare(await readyCapture());
  const etag = (await pub(`/s/${token}/scene`)).headers.get('etag');
  assert.equal((await pub(`/s/${token}/scene`, { headers: { 'if-match': '"something-else"' } })).status, 412);
  assert.equal((await pub(`/s/${token}/scene`, { headers: { 'if-match': etag } })).status, 200);
  assert.equal((await pub(`/s/${token}/scene`, { headers: { 'if-none-match': etag } })).status, 304);
});

test('owner (app router) HTML refuses framing without clobbering an existing policy', async () => {
  const get = async query => (await pub(`/studio${query}`)).headers;
  let h = await get('');
  assert.equal(h.get('content-security-policy'), "frame-ancestors 'none'");
  assert.equal(h.get('x-frame-options'), 'DENY');
  h = await get(`?csp=${encodeURIComponent("default-src 'self';")}`);
  assert.equal(h.get('content-security-policy'), "default-src 'self'; frame-ancestors 'none'");
  // An explicit frame-ancestors and X-Frame-Options are left as they are.
  h = await get(`?csp=${encodeURIComponent("frame-ancestors 'self'")}&xfo=SAMEORIGIN`);
  assert.equal(h.get('content-security-policy'), "frame-ancestors 'self'");
  assert.equal(h.get('x-frame-options'), 'SAMEORIGIN');
  // Not a document: untouched.
  h = await get(`?type=${encodeURIComponent('application/json')}`);
  assert.equal(h.get('content-security-policy'), null);
  assert.equal(h.get('x-frame-options'), null);
  // The embed stays frameable by any site (it never reaches the app-router wrapper).
  const { token } = await createShare(await readyCapture());
  assert.match((await pub(`/s/${token}/embed`)).headers.get('content-security-policy'), /; frame-ancestors \*$/);
});
