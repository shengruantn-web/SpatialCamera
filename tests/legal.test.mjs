// The privacy and terms pages (app/privacy, app/terms, S19), rendered to HTML as the server sends them.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
let pages;
before(async () => {
  const result = await build({
    stdin: { contents: `export { default as Privacy, metadata as privacy } from "./app/privacy/page.tsx"; export { default as Terms, metadata as terms } from "./app/terms/page.tsx";`, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', packages: 'external',
  });
  const cjs = { exports: {} };
  new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, cjs, cjs.exports);
  const { createElement } = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const m = cjs.exports;
  pages = {
    privacy: { html: renderToStaticMarkup(createElement(m.Privacy)), title: m.privacy.title },
    terms: { html: renderToStaticMarkup(createElement(m.Terms)), title: m.terms.title },
  };
});

const text = html => html.replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
const placeholders = html => [...text(html).matchAll(/\[OWNER: ([^\]]+)\]/g)].map(match => match[1]);

test('each page has its title, a link home and the footer links', () => {
  for (const [name, title] of [['privacy', 'Privacy · Spatial Camera'], ['terms', 'Terms · Spatial Camera']]) {
    const { html } = pages[name];
    assert.equal(pages[name].title, title);
    assert.match(html, /<h1>(Privacy|Terms)<\/h1>/);
    assert.match(html, /<a class="brand" href="\/"/);
    const footer = html.slice(html.indexOf('<footer>'));
    for (const href of ['/privacy', '/terms', '/third-party-notices.txt']) assert.ok(footer.includes(`href="${href}"`), `${name} footer links ${href}`);
  }
});

test('every owner-only fact is a visible, highlighted placeholder', () => {
  for (const { html } of Object.values(pages)) {
    const marked = [...html.matchAll(/<mark class="owner-fact">\[OWNER: [^\]<]+\]<\/mark>/g)].length;
    assert.equal(marked, placeholders(html).length, 'each [OWNER: …] is inside mark.owner-fact');
  }
  const all = new Set([...placeholders(pages.privacy.html), ...placeholders(pages.terms.html)]);
  for (const fact of ['legal entity', 'contact email', 'jurisdiction', 'retention period', 'minimum age', 'effective date']) assert.ok(all.has(fact), fact);
});

test('the privacy page names every outside host the site loads from', () => {
  const sources = [
    ...readdirSync('app').filter(file => file.endsWith('.css')).map(file => `app/${file}`),
    ...readdirSync('components').filter(file => file.endsWith('.tsx')).map(file => `components/${file}`),
  ];
  const hosts = new Set(sources.flatMap(file => [...readFileSync(file, 'utf8').matchAll(/https:\/\/([a-z0-9.-]+)/g)].map(match => match[1])));
  assert.ok(hosts.has('fonts.googleapis.com') && hosts.has('sparkjs.dev'), [...hosts].join(', '));
  const privacy = text(pages.privacy.html);
  for (const host of hosts) assert.ok(privacy.includes(host), `the privacy page names ${host}`);
});
