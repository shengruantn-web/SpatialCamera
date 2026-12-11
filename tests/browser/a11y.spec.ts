import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { test, expect, openStudio, SAMPLE_FIXTURE_SPLATS, updateScreenshot } from './fixtures';
import { FIXTURE_CAPTURE_NAME, FIXTURE_SHARE_TOKEN } from './seed.mjs';

// S21 (spec §7.9): every page a visitor can open passes axe with no serious or critical violation, among
// them text contrast, control names and landmarks. Moderate and minor findings do not fail the suite.
const BLOCKING = new Set(['serious', 'critical']);
const sceneShown = updateScreenshot ? /\d[\d.,]*[kM]? splats/ : `${SAMPLE_FIXTURE_SPLATS / 1000}k splats`;

async function expectNoBlockingViolations(page: Page, view: string) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const blocking = violations.filter(violation => BLOCKING.has(violation.impact ?? ''))
    .map(violation => `${violation.id} (${violation.impact}): ${violation.help}\n${violation.nodes.map(node => `  ${node.target.join(' ')}\n    ${node.failureSummary?.replaceAll('\n', '\n    ')}`).join('\n')}`);
  expect(blocking, `${view}: serious or critical axe violations`).toEqual([]);
}

test('the Studio, its capture guide and My captures', async ({ page }) => {
  test.setTimeout(120_000);
  await openStudio(page);
  // The scene's loading overlay is gone, so the check sees the page a visitor reads.
  await expect(page.getByText(sceneShown)).toBeVisible({ timeout: 45_000 });
  await expectNoBlockingViolations(page, 'Studio');
  await page.getByRole('button', { name: 'Capture guide' }).click();
  await expect(page.getByRole('dialog', { name: 'Take the long way around.' })).toBeVisible();
  await expectNoBlockingViolations(page, 'capture guide');
  await page.getByRole('button', { name: 'Ready to capture' }).click();
  await page.getByRole('button', { name: 'My captures' }).click();
  await expect(page.getByRole('heading', { name: 'Your little worlds.' })).toBeVisible();
  await expectNoBlockingViolations(page, 'My captures');
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoBlockingViolations(page, 'Studio on a phone');
});

test('a share page, its embed, a revoked link and pages that do not exist', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto(`/s/${FIXTURE_SHARE_TOKEN}`);
  await expect(page.getByRole('heading', { level: 1, name: FIXTURE_CAPTURE_NAME })).toBeVisible();
  await expect(page.getByText(sceneShown)).toBeVisible({ timeout: 45_000 });
  await expectNoBlockingViolations(page, 'share page');
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoBlockingViolations(page, 'share page on a phone');
  await page.setViewportSize({ width: 1200, height: 750 });

  await page.goto(`/s/${FIXTURE_SHARE_TOKEN}/embed`);
  await expect(page.getByRole('main', { name: FIXTURE_CAPTURE_NAME })).toBeVisible();
  await expect(page.getByText(sceneShown)).toBeVisible({ timeout: 45_000 });
  await expectNoBlockingViolations(page, 'embed');

  // A token no link has: the Worker's own error page, as for a revoked link.
  expect((await page.goto('/s/AAAAAAAAAAAAAAAAAAAAAA'))?.status()).toBe(404);
  await expectNoBlockingViolations(page, 'share error page');
  expect((await page.goto('/s/AAAAAAAAAAAAAAAAAAAAAA/embed'))?.status()).toBe(404);
  await expectNoBlockingViolations(page, 'embed error page');
  expect((await page.goto('/no-such-page'))?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
  await expectNoBlockingViolations(page, 'not found page');
});

test('the privacy and terms pages', async ({ page }) => {
  for (const path of ['/privacy', '/terms']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectNoBlockingViolations(page, path);
  }
});
