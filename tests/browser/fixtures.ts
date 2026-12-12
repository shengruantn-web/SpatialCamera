import { readFileSync } from 'node:fs';
import { test as base, expect, type Page } from '@playwright/test';

/** The Studio's default scene (components/Studio.tsx). The tests serve a local fixture in its place. */
export const SAMPLE_SCENE_URL = 'https://sparkjs.dev/assets/splats/butterfly.spz';
/** Splats in tests/fixtures/sample-scene.spz, so a test can tell the fixture from the real sample (177k). */
export const SAMPLE_FIXTURE_SPLATS = 4000;
/**
 * `syntheticPly(4000)` below, converted by the worker's encoder (`python3 gpu-worker/spz.py scene.ply
 * tests/fixtures/sample-scene.spz`, SPZ v3, deterministic): the browser decodes a real SPZ, as for the sample.
 */
const sampleScene = readFileSync(new URL('../fixtures/sample-scene.spz', import.meta.url));

/**
 * `UPDATE_SCREENSHOT=1` refreshes the canonical preview, public/screenshot.jpeg. That picture shows the real
 * sample scene and web fonts, so in this mode the sample and Google Fonts come from the network.
 */
export const updateScreenshot = process.env.UPDATE_SCREENSHOT === '1';
const liveHosts = new Set(['sparkjs.dev', 'fonts.googleapis.com', 'fonts.gstatic.com']);
/**
 * An http(s) URL on any host but the dev server's. A RegExp rather than a predicate, so Playwright matches it
 * itself and lets the dev server's own requests (hundreds of modules in dev mode) through without the handler.
 */
const leavesLocalhost = /^https?:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/)/;

export type Network = { stubbed: string[]; blocked: string[] };

/**
 * Every test runs offline apart from the dev server: the sample scene is served from the fixture, the
 * Google Fonts stylesheet is answered empty (the page falls back to system fonts), and any other request
 * leaving localhost is aborted and fails the test, so a new remote dependency cannot make CI flaky.
 */
export const test = base.extend<{ network: Network }>({
  network: [async ({ context }, use) => {
    const network: Network = { stubbed: [], blocked: [] };
    await context.route(leavesLocalhost, async route => {
      const url = new URL(route.request().url());
      if (updateScreenshot && liveHosts.has(url.hostname)) return route.continue();
      if (url.href === SAMPLE_SCENE_URL) {
        network.stubbed.push(url.href);
        // A cross-origin fetch, so the fixture needs the CORS header the real host sends.
        return route.fulfill({ body: sampleScene, contentType: 'application/octet-stream', headers: { 'access-control-allow-origin': '*' } });
      }
      if (url.hostname === 'fonts.googleapis.com') {
        network.stubbed.push(url.href);
        return route.fulfill({ body: '', contentType: 'text/css' });
      }
      network.blocked.push(url.href);
      return route.abort('blockedbyclient');
    });
    await use(network);
    expect(network.blocked, 'requests outside localhost: serve them in tests/browser/fixtures.ts or drop them').toEqual([]);
  }, { auto: true }],
});
export { expect };

/**
 * Opens the Studio once it can be used. The server-rendered page shows every button before React has
 * hydrated it, and a click in that window is lost; on a cold dev server (every CI run) hydration takes
 * seconds. The Studio's first poll for /api/health starts in an effect, so its answer means hydration is done.
 */
export async function openStudio(page: Page) {
  const polled = page.waitForResponse(response => new URL(response.url()).pathname === '/api/health');
  await page.goto('/');
  await polled;
}

/** Chooses 12 small PNG photos, the fewest a capture accepts (lib/validation.ts MIN_IMAGES), in the Studio's picker. */
export async function choosePhotos(page: Page) {
  const png = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 32;
    const context = canvas.getContext('2d')!; context.fillStyle = '#74856a'; context.fillRect(0, 0, 32, 32);
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
  await page.getByLabel('Choose capture photos').setInputFiles(Array.from({ length: 12 }, (_, i) => ({ name: `fixture-${i}.png`, mimeType: 'image/png', buffer: png })));
}

/** A small, asymmetric Gaussian PLY: three coloured clusters at different places, so any turn changes the picture. */
export function syntheticPly(count: number) {
  const names = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const body = new Float32Array(count * names.length);
  let state = 7;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let i = 0; i < count; i++) {
    const arm = i % 3;
    const row = [arm * 2 - 2 + next() * 0.6, next() * 0.6 + arm * 0.5, next() * 0.6, arm === 0 ? 1.5 : -1, arm === 1 ? 1.5 : -1, arm === 2 ? 1.5 : -1, 4, -3.5, -3.5, -3.5, 1, 0, 0, 0];
    body.set(row, i * names.length);
  }
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n${names.map(name => `property float ${name}\n`).join('')}end_header\n`;
  return Buffer.concat([Buffer.from(header, 'ascii'), Buffer.from(body.buffer)]);
}
