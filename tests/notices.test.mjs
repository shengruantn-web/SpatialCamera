// S19: public/third-party-notices.txt (scripts/third-party-notices.mjs). The committed file must match the
// installed packages; CI's `npm run notices:check` also compares it with what the build shipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTICES, renderNotices } from '../scripts/third-party-notices.mjs';

const committed = readFileSync(NOTICES, 'utf8');

/** The packages listed in the committed file's summary table. */
function listedPackages() {
  const table = committed.slice(0, committed.indexOf('\nThis file is generated'));
  return [...table.matchAll(/^ {2}(\S+) +(\S+) +\S+ +(browser|server|browser, server)$/gm)]
    .map(([, name, version, where]) => ({ name, version, dir: `node_modules/${name}`, in: where.split(', ') }));
}

test('the committed notices list the installed version of each package, with current licence texts', async () => {
  const packages = listedPackages();
  assert.ok(packages.length >= 10, `only ${packages.length} packages parsed from ${NOTICES}`);
  for (const { name, version, dir } of packages) {
    const installed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    assert.equal(installed, version, `${name} is ${installed} in node_modules but ${version} in ${NOTICES}. Run npm run notices.`);
  }
  assert.equal(await renderNotices(packages), committed, `${NOTICES} is out of date. Run npm run notices.`);
});

test('the output does not depend on the order of the build manifest', async () => {
  const packages = listedPackages();
  assert.equal(await renderNotices([...packages].reverse()), await renderNotices(packages));
});

test('every copyright line of every licence file is kept', async () => {
  const text = await renderNotices(listedPackages());
  const files = listedPackages().flatMap(({ dir }) => readdirSync(dir).filter(name => /^licen[cs]e/i.test(name)).map(name => join(dir, name)))
    .filter(file => !['node_modules/vite/LICENSE.md', 'node_modules/libheif-js/LICENSE'].includes(file))
    .concat('node_modules/libheif-js/libheif-wasm/LICENSE', 'node_modules/@vitejs/plugin-react/LICENSE');
  for (const file of files) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/).filter(line => /copyright \(c\)|copyright ©/i.test(line))) {
      assert.ok(text.includes(line.trim()), `${file}: "${line.trim()}" is missing`);
    }
  }
  assert.ok(text.includes('Copyright (c) 2019-present, VoidZero Inc. and Vite contributors'));
  assert.ok(!text.includes('# Licenses of bundled dependencies'), 'only Vite core ships, not the code bundled into Vite');
});

test('the libheif-js LGPL entry keeps its versions, full licence and source offer', async () => {
  const text = await renderNotices(listedPackages());
  for (const expected of [
    'libheif-js                1.23.5    LGPL-3.0    browser',
    '  * libheif 1.23.5',
    '  * libde265 1.0.15',
    'Copyright (c) Kiril Vatev.',
    'Replacing the library',
    'or to ask for a copy of the corresponding source code,\n  contact the operator of this SpatialCamera site.',
    'GNU LESSER GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007',
    'GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007',
  ]) assert.ok(text.includes(expected), `missing: ${expected}`);
});

test('a package without a licence file, or a libheif-js the notes do not describe, stops the script', async () => {
  const root = mkdtempSync(join(tmpdir(), 'notices-'));
  try {
    mkdirSync(join(root, 'node_modules/unlicensed'), { recursive: true });
    writeFileSync(join(root, 'node_modules/unlicensed/package.json'), '{"name":"unlicensed","version":"1.0.0","license":"MIT"}');
    await assert.rejects(renderNotices([{ name: 'unlicensed', version: '1.0.0', dir: 'node_modules/unlicensed', in: ['browser'] }], root),
      /unlicensed 1\.0\.0 ships no licence file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  await assert.rejects(renderNotices([{ name: 'libheif-js', version: '1.24.0', dir: 'node_modules/libheif-js', in: ['browser'] }]),
    /libheif-js is 1\.24\.0/);
});
