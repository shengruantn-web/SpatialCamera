import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { deflateSync } from 'node:zlib';

test('Drizzle loader transforms TypeScript through its sync and async esbuild interfaces', async () => {
  const drizzle = createRequire(import.meta.resolve('drizzle-kit'));
  const loader = createRequire(drizzle.resolve('@esbuild-kit/esm-loader'));
  // Bypass core-utils' disk cache so this exercises the installed transformer.
  const prior = process.env.ESBK_DISABLE_CACHE;
  process.env.ESBK_DISABLE_CACHE = '1';
  let utils;
  try {
    utils = loader('@esbuild-kit/core-utils');
  } finally {
    if (prior === undefined) delete process.env.ESBK_DISABLE_CACHE;
    else process.env.ESBK_DISABLE_CACHE = prior;
  }
  for (const [method, value] of [['transform', 20], ['transformSync', 21]]) {
    const source = `const double = (n: number): number => n * 2; globalThis.result = double(${value});`;
    const { code } = await utils[method](source, 'fixture.ts');
    const sandbox = {};
    runInNewContext(code, sandbox);
    assert.equal(sandbox.result, value * 2);
  }
});

test('Satori’s WOFF inflater fills the caller-supplied table buffer', () => {
  const vinext = createRequire(import.meta.resolve('vinext'));
  const og = createRequire(vinext.resolve('@vercel/og'));
  const satori = createRequire(og.resolve('satori'));
  const { inflateSync } = satori('fflate');
  const original = Uint8Array.from({ length: 512 }, (_, i) => (i % 17) + 1);
  const compressed = deflateSync(original);
  const table = new Uint8Array(original.length);
  // WOFF tables are zlib-wrapped. Satori skips the two-byte header and reads the supplied buffer.
  inflateSync(compressed.subarray(2), table);
  assert.deepEqual(table, original);
});
