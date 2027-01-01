import { test, expect, openStudio } from './fixtures';
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));

// S19: the legal pages must work for a visitor who is not signed in, so they may not call the API.
test('privacy, terms and notices are reachable from every footer without the API', async ({ page }) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const api: string[] = [];
  page.on('request', request => { const path = new URL(request.url()).pathname; if (path.startsWith('/api/')) api.push(path); });

  await page.goto('/privacy');
  await expect(page.getByRole('heading', { level: 1, name: 'Privacy' })).toBeVisible();
  await expect(page).toHaveTitle('Privacy · Spatial Camera');
  await expect(page.locator('footer')).toContainText(`Spatial Camera v${version}`);
  await expect(page.locator('mark.owner-fact').first()).toContainText('[OWNER:');
  const legal = page.getByRole('navigation', { name: 'Legal' });
  await legal.getByRole('link', { name: 'Terms' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Terms' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Third-party notices' }).first()).toHaveAttribute('href', '/third-party-notices.txt');
  const notices = await page.request.get('/third-party-notices.txt');
  expect(notices.ok()).toBe(true);
  expect(await notices.text()).toContain('libheif-js');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.setViewportSize({ width: 1200, height: 750 });
  expect(api).toEqual([]);

  await openStudio(page);
  await expect(page.locator('footer')).toContainText(`Spatial Camera v${version}`);
  await page.getByRole('navigation', { name: 'Legal' }).getByRole('link', { name: 'Privacy' }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await page.getByRole('link', { name: /^spatial camera.*home$/ }).click();
  await expect(page.getByRole('heading', { name: 'Places worth keeping.' })).toBeVisible();
  expect(errors).toEqual([]);
});
