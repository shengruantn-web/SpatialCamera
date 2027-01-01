// S29. The Sites gateway, visitor identity and processor credentials are separate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smoke, urlProblem } from '../scripts/smoke-prod.mjs';

const base = 'https://site.invalid';
const token = 'private-test-only-token-0123456789';
const secret = 'private-gateway-secret';
const status = {
  captures: { uploading: 0, queued: 1, previewing: 0, aligning: 0, training: 0, exporting: 0, ready: 2, failed: 0, deleting: 0 },
  oldest_queued_age_s: 30, worker_seen_age_s: null, cron_run_age_s: 300,
  stuck_deletions: 0, gc_gave_up: 0, failed_last_24h: 0,
};

async function probe({ change = {}, answer } = {}) {
  const seen = [];
  const results = await smoke(base, {
    privateSite: true, token, gatewayHeaders: { 'X-Service': secret },
    async fetch(url, opts) {
      const path = new URL(url).pathname;
      const headers = new Headers(opts.headers);
      seen.push({ url, path, headers, method: opts.method ?? 'GET', redirect: opts.redirect });
      const reply = answer?.(path, headers);
      if (reply) return reply;
      if (path !== '/api/worker/status') return new Response('Sign in', { status: 401 });
      if (!headers.has('authorization')) return Response.json({ error: 'Unauthorized worker.' }, { status: 401 });
      return Response.json({ ...status, ...change });
    },
  });
  const output = JSON.stringify(results);
  for (const value of [token, secret, 'secret-redirect', 'gateway-private-error']) assert.ok(!output.includes(value));
  return { seen, results, failed: results.filter(r => !r.ok) };
}

test('private smoke uses only GETs and isolates the two processor probes from signed-out routes', async () => {
  const { seen, failed } = await probe();
  assert.deepEqual(failed, []);
  assert.ok(seen.every(r => r.method === 'GET' && r.redirect === 'manual' && new URL(r.url).origin === base));
  assert.ok(seen.some(r => r.path === '/'));
  assert.ok(seen.some(r => r.path.startsWith('/s/')));
  assert.ok(seen.some(r => r.path === '/api/health' && r.headers.has('oai-authenticated-user-email')));
  assert.ok(!seen.some(r => r.path.startsWith('/api/captures')));
  const ops = seen.filter(r => r.path === '/api/worker/status');
  assert.equal(ops.length, 2);
  assert.deepEqual(ops.map(r => r.headers.get('authorization')), [null, 'Bearer ' + token]);
  for (const r of seen) {
    assert.equal(r.headers.get('x-service'), ops.includes(r) ? secret : null);
    if (!ops.includes(r)) assert.equal(r.headers.has('authorization'), false);
  }
});

test('a private release fails if the owner page, a locked page, or a forged identity gets through', async () => {
  for (const path of ['/', '/privacy', '/terms', '/third-party-notices.txt', '/favicon.svg', '/api/health', '/s/']) {
    const result = await probe({ answer: p => (path === '/s/' ? p.startsWith(path) : p === path) ? new Response('welcome') : null });
    assert.equal(result.failed.length, 1, path);
  }
});

test('a redirect, gateway error or sign-in HTML with 200 cannot prove a private access denial', async () => {
  for (const code of [200, 302, 403, 404, 500]) {
    const { failed } = await probe({ answer: p => p === '/' ? new Response('gateway-private-error', {
      status: code, headers: { Location: 'https://login.invalid/?ticket=secret-redirect', 'Content-Type': 'text/html' },
    }) : null });
    assert.equal(failed.length, 1, String(code));
  }
});

test('the gateway service alone must not authorize a processor or conceal the worker response', async () => {
  for (const response of [Response.json(status), new Response('sign in', { status: 401 }), Response.json({ error: 'gateway-private-error' }, { status: 401 })]) {
    const { failed } = await probe({ answer: (p, h) => p === '/api/worker/status' && !h.has('authorization') ? response : null });
    assert.equal(failed.length, 1);
  }
});

test('private smoke rejects malformed counts, broken credentials, and outstanding cleanup', async () => {
  for (const change of [{ captures: {} }, { captures: { queued: 0 } }, { captures: { ...status.captures, queued: '0' } },
    { captures: { ...status.captures, training: -1 } }, { failed_last_24h: false },
    { worker_seen_age_s: undefined }, { oldest_queued_age_s: -1 },
    { gc_gave_up: -1 }, { stuck_deletions: 0.5 }, { gc_gave_up: 1 }, { stuck_deletions: 2 }, { stuck_deletions: undefined }]) {
    assert.ok((await probe({ change })).failed.length, JSON.stringify(change));
  }
  for (const code of [401, 503]) {
    const result = await probe({ answer: (p, h) => h.has('authorization')
      ? Response.json({ error: 'gateway-private-error ' + secret + token }, { status: code }) : null });
    assert.ok(result.failed.length);
    assert.doesNotMatch(JSON.stringify(result.failed), /WORKER_TOKEN does not match/);
  }
});

test('private smoke requires an actual, recent cron heartbeat and never counts an absent one', async () => {
  for (const age of [null, undefined, -1, 1.2, '1', false, 601]) {
    const { failed } = await probe({ change: { cron_run_age_s: age } });
    assert.equal(failed.length, 1, String(age));
    assert.match(failed[0].name, /cron/);
  }
  for (const age of [0, 600]) assert.deepEqual((await probe({ change: { cron_run_age_s: age } })).failed, []);
});

test('an operator URL cannot carry credentials or disguise the target host', () => {
  assert.ok(urlProblem('https://our-site.invalid@unrelated.invalid'));
  assert.ok(urlProblem('https://user:password@site.invalid'));
  assert.ok(urlProblem('https://site.invalid/?secret'));
  assert.ok(urlProblem('https://site.invalid/#secret'));
  assert.ok(urlProblem('http://site.invalid'));
  assert.equal(urlProblem('http://127.0.0.1:3000'), null);
  assert.equal(urlProblem(base), null);
});
