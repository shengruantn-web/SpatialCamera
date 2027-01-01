import { readFile } from 'node:fs/promises';
import { test, expect, openStudio } from './fixtures';

for (const mode of ['desktop', 'phone'] as const) {
  test(`owner downloads a capture report on ${mode}`, async ({ page }) => {
    if (mode === 'phone') await page.setViewportSize({ width: 390, height: 844 });
    const captures = ['queued', 'failed', 'ready'].map(status => ({
      id: status, name: `Lab ${status}`, status, created_at: 1, updated_at: 1, image_count: 12, uploaded_count: 12,
      queued_at: 1000, ready_at: status === 'ready' ? 125000 : null, alignment_ratio: status === 'ready' ? 0.875 : null,
      error: status === 'failed' ? 'Alignment failed.' : null, result_bytes: null,
    }));
    await page.route('**/api/captures', route => route.fulfill({ json: { captures } }));
    await page.route('**/api/health', route => route.fulfill({ json: { processor: true } }));
    const report = page.getByRole('button', { name: 'Download capture report' });
    await openStudio(page);
    await expect(report).toHaveCount(0);
    for (const status of ['queued', 'failed', 'ready']) {
      await page.getByRole('button', { name: /My captures/ }).click();
      await page.getByRole('button', { name: new RegExp(`^Lab ${status}`) }).click();
      if (status === 'queued') {
        await expect(page.getByRole('heading', { name: 'Lab queued' })).toBeVisible();
        await expect(report).toHaveCount(0);
        continue;
      }
      if (status === 'failed') await expect(page.getByText(/Save it before retrying/)).toBeVisible();
      if (status === 'ready') {
        await expect(page.getByText('87.5%')).toBeVisible();
        await expect(page.getByText('2 min 4 s')).toBeVisible();
      }
      const endpoint = `**/api/captures/${status}/report.json`;
      await page.route(endpoint, route => route.fulfill({ status: 503, json: { error: 'Report unavailable.' } }));
      await report.click();
      await expect(page.getByRole('alert').filter({ hasText: 'Report unavailable.' })).toBeVisible();
      const body = { schema_version: 1, capture_id: status, status, timestamps_ms: { queued: 1000 } };
      await page.route(endpoint, route => route.fulfill({ json: { ...body, timestamps_ms: { queued: 2000 } } }));
      await report.click();
      await expect(page.getByRole('alert').filter({ hasText: 'no longer matches' })).toBeVisible();
      await page.route(endpoint, route => route.fulfill({ json: body }));
      const pending = page.waitForEvent('download');
      await report.click();
      const file = await pending;
      expect(file.suggestedFilename()).toBe(`capture-${status}-report.json`);
      expect(JSON.parse(await readFile((await file.path())!, 'utf8'))).toEqual(body);
    }
    await page.route('**/api/captures/ready/report.json', route => route.fulfill({ status: 401 }));
    await report.click();
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  });
}
