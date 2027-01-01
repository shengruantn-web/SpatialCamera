import { test, expect } from '@playwright/test';
import { openStudio, SAMPLE_SCENE_URL } from './fixtures';

/**
 * S17: the home page's sample comes from sparkjs.dev, which gzips it and sends the compressed size as
 * Content-Length. The hermetic suite serves a local copy instead, so only this check loads the real one. It
 * needs the network and is never run in CI: `REMOTE_SAMPLE=1 npx playwright test remote-sample`.
 * It uses Playwright's own `test`, without the fixture that keeps every other test offline.
 */
test('the real sample scene from sparkjs.dev loads on the home page', async ({ page }) => {
  test.skip(process.env.REMOTE_SAMPLE !== '1', 'loads the real sample from the network: run with REMOTE_SAMPLE=1');
  test.setTimeout(300_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const sample = page.waitForResponse(SAMPLE_SCENE_URL, { timeout: 120_000 });
  const opened = Date.now();
  await openStudio(page);
  const response = await sample;
  await response.finished();
  // What the host sent, as Playwright sees it (the page itself cannot read Content-Encoding).
  const headers = await response.allHeaders();
  const timing = response.request().timing();
  console.log(`sample: content-encoding=${headers['content-encoding'] ?? 'none'} content-length=${headers['content-length']} downloaded in ${Math.round(timing.responseEnd)}ms`);
  // The splat count appears only once the scene has decoded; a failed load shows an alert instead. Next's
  // route announcer is an empty alert on every page, so only an alert with text counts.
  const failure = page.getByRole('alert').filter({ hasText: /\S/ });
  await expect(page.getByText(/\d+k splats/).or(failure)).toBeVisible({ timeout: 180_000 });
  expect(await failure.allTextContents(), 'the viewer reported a failure').toEqual([]);
  console.log(`shown: "${await page.getByText(/\d+k splats/).textContent()}" ${Date.now() - opened}ms after opening the page`);
  expect(errors).toEqual([]);
});
