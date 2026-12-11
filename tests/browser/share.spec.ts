import type { Page } from '@playwright/test';
import { test, expect, SAMPLE_FIXTURE_SPLATS } from './fixtures';
import { FIXTURE_CAPTURE_NAME, FIXTURE_SHARE_TOKEN } from './seed.mjs';

const sceneShown = `${SAMPLE_FIXTURE_SPLATS / 1000}k splats`;

type Violation = { page: string; directive: string; blocked: string; source: string };
/**
 * React's development Flight client builds fake stack frames with eval, which the policy refuses; React
 * catches the refusal, and production bundles have no such code (spec §7.9 records the production check).
 */
const reactDevelopmentEval = (violation: Violation) => violation.directive === 'script-src' && violation.blocked === 'eval'
  && violation.source.includes('/react-server-dom-webpack_client');

/** Every Content Security Policy violation the documents report. */
async function watchPolicy(page: Page) {
  const violations: Violation[] = [];
  await page.exposeFunction('reportPolicyViolation', (violation: Violation) => { violations.push(violation); });
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', event => {
    void (window as unknown as { reportPolicyViolation(violation: Violation): Promise<void> }).reportPolicyViolation({
      page: location.pathname, directive: event.effectiveDirective, blocked: event.blockedURI, source: event.sourceFile,
    });
  }));
  return () => violations.filter(violation => !reactDevelopmentEval(violation));
}

// S21 (spec §7.9): what a stranger who opens a share link sees, under the policies the Worker sends.
test('a share link opens a branded page named after the capture, with legal links and no policy violation', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const violations = await watchPolicy(page);

  const response = await page.goto(`/s/${FIXTURE_SHARE_TOKEN}`);
  expect(response?.headers()['content-security-policy']).toMatch(/script-src 'self' 'nonce-[^']+' 'wasm-unsafe-eval'/);
  await expect(page).toHaveTitle(`${FIXTURE_CAPTURE_NAME} · Spatial Camera`);
  await expect(page.locator('meta[property="og:title"]')).toHaveAttribute('content', FIXTURE_CAPTURE_NAME);
  await expect(page.locator('meta[name="twitter:title"]')).toHaveAttribute('content', FIXTURE_CAPTURE_NAME);
  await expect(page.locator('meta[property="og:image"], meta[name="twitter:image"], meta[property="og:url"]')).toHaveCount(0);
  await expect(page.getByText(sceneShown)).toBeVisible({ timeout: 45_000 });

  await expect(page.getByRole('banner').getByRole('link', { name: /^spatial camera.*home$/ })).toHaveAttribute('href', '/');
  const levels = await page.locator('h1, h2, h3, h4, h5, h6').evaluateAll(headings => headings.map(heading => Number(heading.tagName[1])));
  expect(levels).toEqual([1, 2, 3]);
  const legal = page.getByRole('navigation', { name: 'Legal' });
  await expect(legal.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
  await expect(legal.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms');
  await legal.getByRole('link', { name: 'Report this capture' }).click();
  await expect(page).toHaveURL(/\/terms#report$/);
  await expect(page.getByRole('heading', { level: 2, name: 'Reporting a shared scene' })).toBeInViewport();

  await page.goto(`/s/${FIXTURE_SHARE_TOKEN}/embed`);
  await expect(page.getByRole('main', { name: FIXTURE_CAPTURE_NAME })).toBeVisible();
  await expect(page.getByText(sceneShown)).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('banner')).toHaveCount(0);
  await expect(page.getByRole('navigation', { name: 'Legal' })).toHaveCount(0);

  expect((await page.goto('/s/AAAAAAAAAAAAAAAAAAAAAA'))?.status()).toBe(404);
  await expect(page).toHaveTitle('This link is not available · Spatial Camera');
  await expect(page.getByRole('link', { name: /^spatial camera.*home$/ })).toHaveAttribute('href', '/');
  await expect(page.getByRole('navigation', { name: 'Legal' }).getByRole('link')).toHaveText(['Privacy', 'Terms']);

  expect((await page.goto('/no-such-page'))?.status()).toBe(404);
  await expect(page).toHaveTitle('Page not found · Spatial Camera');
  await expect(page.getByRole('link', { name: 'go to the Studio' })).toHaveAttribute('href', '/');

  await page.goto(`/s/${FIXTURE_SHARE_TOKEN}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText(sceneShown)).toBeVisible({ timeout: 45_000 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  expect(violations()).toEqual([]);
  expect(errors).toEqual([]);
});
