// S21 (spec §7.9): what a stranger sees: the share page's title and link previews, the 404 page and the
// footer's report link, rendered to HTML as the server sends them.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
let m, render;
async function load(contents, plugins = []) {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external', plugins,
  });
  const cjs = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, cjs, cjs.exports);
  return cjs.exports;
}
before(async () => {
  m = await load(`export { default as NotFound, metadata as notFound } from "./app/not-found.tsx";
    export { default as Terms } from "./app/terms/page.tsx";
    export { default as SiteFooter } from "./components/SiteFooter.tsx";
    export { SHARE_NAME_HEADER, sharedName, shareMetadata } from "./lib/share-page.ts";`);
  const { createElement } = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  render = (component, props) => renderToStaticMarkup(createElement(component, props));
});

test('the share page reads the capture name the Worker sent, and falls back when there is none', () => {
  const headers = value => new Headers(value === undefined ? {} : { [m.SHARE_NAME_HEADER]: value });
  assert.equal(m.SHARE_NAME_HEADER, 'x-share-name');
  assert.equal(m.sharedName(headers(encodeURIComponent('Garden <wall> ☕'))), 'Garden <wall> ☕');
  assert.equal(m.sharedName(headers()), 'Shared scene');
  assert.equal(m.sharedName(headers('%20%20')), 'Shared scene');
  assert.equal(m.sharedName(headers('%E0%A4%A')), 'Shared scene', 'malformed encoding');
});

test('the title and link previews carry the capture name and nothing else about it', () => {
  const metadata = m.shareMetadata('Garden <wall>');
  assert.equal(metadata.title, 'Garden <wall> · Spatial Camera');
  assert.deepEqual(metadata.openGraph, { title: 'Garden <wall>', description: metadata.description, siteName: 'Spatial Camera', type: 'website' });
  assert.deepEqual(metadata.twitter, { card: 'summary', title: 'Garden <wall>', description: metadata.description });
  assert.deepEqual(metadata.robots, { index: false, follow: false });
  assert.equal(metadata.referrer, 'no-referrer');
  assert.doesNotMatch(JSON.stringify(metadata), /@|\/s\/|image|url/i, 'no owner, link, token or picture');
});

test('the 404 page has its title, a link home and the legal footer', () => {
  assert.equal(m.notFound.title, 'Page not found · Spatial Camera');
  const html = render(m.NotFound);
  assert.match(html, /<h1>Page not found<\/h1>/);
  assert.match(html, /<a class="brand" href="\/">.*spatial .*camera.*LAB.*<span class="sr-only">home<\/span><\/a>/);
  assert.match(html, /<a href="\/">go to the Studio<\/a>/);
  assert.ok(html.slice(html.indexOf('<footer>')).includes('href="/privacy"'));
});

test('the footer shows the app version from package.json as it was at build time', async () => {
  assert.ok(render(m.SiteFooter).includes(`Spatial Camera v${require('../package.json').version}<`));
  const bumped = { name: 'bumped-version', setup(b) { b.onLoad({ filter: /[\\/]package\.json$/ }, () => ({ contents: '{"version":"9.9.9-test"}', loader: 'json' })); } };
  const rebuilt = await load('export { default as SiteFooter } from "./components/SiteFooter.tsx";', [bumped]);
  assert.ok(render(rebuilt.SiteFooter).includes('Spatial Camera v9.9.9-test<'), 'a new version in package.json reaches the footer with no other change');
});

test('only the share page footer links to how to report a capture, which the terms describe', () => {
  assert.match(render(m.SiteFooter, { report: true }), /<nav aria-label="Legal"><a href="\/terms#report">Report this capture<\/a>/);
  assert.doesNotMatch(render(m.SiteFooter), /#report/);
  assert.match(render(m.Terms), /<h2 id="report">Reporting a shared scene<\/h2><p>To report a shared scene[^<]*<mark class="owner-fact">\[OWNER: abuse contact\]<\/mark>/);
});
