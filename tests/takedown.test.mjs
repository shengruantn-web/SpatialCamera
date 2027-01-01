// S19: `npm run takedown` (scripts/takedown.mjs). The hash must match worker/share.ts, the SQL must only
// touch the one link, and the wrangler run must open the same local database file as the dev server.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { applyMigrations } from '../db/migrate.mjs';
import { LOCAL_DATABASE, parseCommand, shareToken, takedown, takedownOutcome, takedownSql, tokenHash, wranglerArgs, wranglerConfig } from '../scripts/takedown.mjs';

let worker;
before(async () => {
  const result = await build({
    stdin: { contents: 'export { hashShareToken, newShareToken } from "./worker/share.ts";', resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, format: 'esm', platform: 'neutral',
  });
  worker = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
});

const TOKEN = 'AbCdEfGhIjKlMnOpQr-_99';

test('the token hash is the one worker/share.ts stores', async () => {
  for (const token of [TOKEN, ...Array.from({ length: 20 }, () => worker.newShareToken())]) {
    assert.equal(tokenHash(token), await worker.hashShareToken(token));
  }
  assert.match(tokenHash(TOKEN), /^[0-9a-f]{64}$/);
});

test('share links, paths and bare tokens all yield the token', () => {
  for (const input of [
    TOKEN, `  ${TOKEN}\n`, `/s/${TOKEN}`, `/s/${TOKEN}/`,
    `https://spatial.example/s/${TOKEN}`, `https://spatial.example/s/${TOKEN}/embed`, `http://127.0.0.1:3000/s/${TOKEN}/scene?lod=0`,
    `https://spatial.example/s/${TOKEN}/info#top`, `https://spatial.example/s/${TOKEN}/download`, `spatial.example/s/${TOKEN}`,
  ]) assert.equal(shareToken(input), TOKEN, input);
});

test('anything that is not a share link is refused', () => {
  for (const input of [
    '', '   ', TOKEN.slice(1), `${TOKEN}x`, `${TOKEN.slice(1)}+`, `${TOKEN.slice(1)}=`, `https://spatial.example/s/${TOKEN}/other`,
    `https://spatial.example/api/s/${TOKEN}`, `https://spatial.example/${TOKEN}`, `https://spatial.example/s/${TOKEN}/embed/x`, "x' OR 1=1 --",
  ]) assert.throws(() => shareToken(input), /Not a share link or token/, input);
});

test('the SQL revokes only that hash, only once, then reads the row back', () => {
  const hash = tokenHash(TOKEN);
  assert.equal(takedownSql(hash, 1_700_000_000_000), [
    `UPDATE shares SET revoked_at=1700000000000 WHERE token_hash='${hash}' AND revoked_at IS NULL RETURNING id;`,
    'SELECT s.id, s.capture_id, s.created_at, s.revoked_at, s.views, s.allow_download, c.status AS capture_status',
    `FROM shares s LEFT JOIN captures c ON c.id=s.capture_id WHERE s.token_hash='${hash}';`,
  ].join('\n'));
  for (const bad of [hash.toUpperCase(), hash.slice(1), `${hash.slice(0, 60)}' --`, "' OR 1=1 --"]) assert.throws(() => takedownSql(bad, 1), /64 lowercase hex/);
  for (const bad of [0, -1, 1.5, Number.NaN, '1', 2 ** 53]) assert.throws(() => takedownSql(hash, bad), /epoch milliseconds/);
});

test('the outcome is read from wrangler --json output', () => {
  const share = { id: 'share-1', capture_id: 'cap-1', created_at: 0, revoked_at: 1000, views: 4, allow_download: 1, capture_status: 'ready' };
  const revoked = takedownOutcome([{ success: true, results: [{ id: 'share-1' }] }, { success: true, results: [share] }], 'the local dev database');
  assert.equal(revoked.outcome, 'revoked');
  assert.equal(revoked.message, 'Revoked share share-1 of capture cap-1 (created 1970-01-01T00:00:00.000Z, 4 views, PLY download allowed) in the local dev database at 1970-01-01T00:00:01.000Z. The link and its embed now return 404.');
  assert.equal(takedownOutcome([{ success: true, results: [] }, { success: true, results: [share] }], 'x').outcome, 'already-revoked');
  assert.equal(takedownOutcome([{ success: true, results: [] }, { success: true, results: [] }], 'x').outcome, 'not-found');
  for (const bad of [null, {}, [], [{ success: true, results: [] }], [{ success: false }, { success: true, results: [] }]]) {
    assert.throws(() => takedownOutcome(bad, 'x'), /Unexpected output from wrangler/);
  }
});

test('local runs use the dev database entry; remote runs look the database up by name', () => {
  assert.deepEqual(wranglerConfig(false).d1_databases, [LOCAL_DATABASE]);
  assert.deepEqual(wranglerConfig(true).d1_databases, []);
  assert.deepEqual(wranglerArgs({ remote: false, database: 'ignored', config: '/c.json', persistTo: '/state', sql: 'SQL' }),
    ['d1', 'execute', 'DB', '--config', '/c.json', '--local', '--persist-to', '/state', '--json', '--command', 'SQL']);
  assert.deepEqual(wranglerArgs({ remote: true, database: 'prod-db', config: '/c.json', persistTo: '/state', sql: 'SQL' }),
    ['d1', 'execute', 'prod-db', '--config', '/c.json', '--remote', '--json', '--command', 'SQL']);
});

// S20: the dev server's placeholder name is never a production target, so --remote has no default database.
test('--remote runs only with the production database named; --database only with --remote', () => {
  assert.deepEqual(parseCommand([TOKEN]), { input: TOKEN, remote: false, database: undefined });
  assert.deepEqual(parseCommand([TOKEN, '--remote', '--database', 'prod-db']), { input: TOKEN, remote: true, database: 'prod-db' });
  assert.throws(() => parseCommand([TOKEN, '--remote']), /--remote needs --database <name>/);
  assert.throws(() => parseCommand([TOKEN, '--database', 'prod-db']), /--database needs --remote/);
  assert.throws(() => parseCommand([]), /exactly one/);
  assert.throws(() => parseCommand([TOKEN, TOKEN]), /exactly one/);
  assert.throws(() => parseCommand([TOKEN, '--remot']), /Unknown option/);
  assert.deepEqual(parseCommand(['--help']), { help: true });
});

test('a local takedown revokes the link in the file the dev server uses', { timeout: 60_000 }, async () => {
  const state = mkdtempSync(join(tmpdir(), 'takedown-test-'));
  // The same options db/migrate.mjs (and so the dev server's state) uses, rooted in a temporary directory.
  const open = () => new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response(null); } }', compatibilityDate: '2026-01-01',
    d1Databases: { DB: LOCAL_DATABASE.database_id }, resourcePersistencePath: join(state, 'v3') }));
  try {
    let mf = open(), db = await mf.getD1Database('DB');
    await applyMigrations(db);
    await db.prepare("INSERT INTO captures (id, owner, name, status, created_at, updated_at, image_count) VALUES ('cap-1','owner@example.invalid','Room','ready',1,1,12)").run();
    const other = 'ZZZZZZZZZZZZZZZZZZZZZZ';
    for (const [id, token] of [['share-1', TOKEN], ['share-2', other]]) {
      await db.prepare("INSERT INTO shares (id, capture_id, token_hash, created_at, views) VALUES (?, 'cap-1', ?, 1, 2)").bind(id, tokenHash(token)).run();
    }
    await mf.dispose();

    const log = [];
    const first = takedown(`https://spatial.example/s/${TOKEN}/embed`, { persistTo: state, now: 5000, log: line => log.push(line) });
    assert.equal(first.outcome, 'revoked');
    assert.equal(first.share.id, 'share-1');
    assert.match(log[0], new RegExp(`Token hash: ${tokenHash(TOKEN)}`));
    assert.equal(takedown(TOKEN, { persistTo: state, now: 9000, log() {} }).outcome, 'already-revoked');
    assert.equal(takedown('yyyyyyyyyyyyyyyyyyyyyy', { persistTo: state, log() {} }).outcome, 'not-found');

    mf = open(); db = await mf.getD1Database('DB');
    const rows = (await db.prepare('SELECT id, revoked_at FROM shares ORDER BY id').all()).results;
    await mf.dispose();
    assert.deepEqual(rows, [{ id: 'share-1', revoked_at: 5000 }, { id: 'share-2', revoked_at: null }]);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
