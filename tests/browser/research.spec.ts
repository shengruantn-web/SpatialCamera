import { test, expect, openStudio, choosePhotos } from './fixtures';

for (const optedIn of [false, true]) {
  test(`photo creation sends the COLMAP choice only when selected (${optedIn})`, async ({ page }) => {
    await page.route('**/api/health', route => route.fulfill({ json: { processor: true } }));
    await page.route('**/api/captures', route => route.request().method() === 'POST'
      ? route.fulfill({ status: 503, json: { error: 'Fixture upload stopped' } })
      : route.fulfill({ json: { captures: [] } }));
    await openStudio(page);
    const option = page.getByRole('checkbox', { name: 'Include registered photos and cameras' });
    await expect(option).toHaveCount(0);
    await choosePhotos(page);
    await expect(option).not.toBeChecked();
    await option.check();
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(option).toHaveCount(0);
    await choosePhotos(page);
    await expect(option).not.toBeChecked();
    if (optedIn) await option.check();
    await page.getByLabel('Name your capture').fill('Photo set');
    const post = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/api/captures'));
    await page.getByRole('button', { name: 'Create 3D splat' }).click();
    expect((await post).postDataJSON().research_export).toBe(optedIn ? true : undefined);
  });
}

test('the owner sees compatible-worker guidance and the finished package', async ({ page }) => {
  const captures = ['queued', 'ready'].map(status => ({
    id: status, status, name: `Research ${status}`, research_export: 1, source_kind: 'photos',
    research_bytes: status === 'ready' ? 2097152 : null, created_at: 1, updated_at: 1, image_count: 12, uploaded_count: 12,
  }));
  await page.route('**/api/captures', route => route.fulfill({ json: { captures } }));
  await page.route('**/api/health', route => route.fulfill({ json: { processor: true } }));
  await openStudio(page);
  const link = page.getByRole('link', { name: /Download COLMAP package/ });
  for (const status of ['queued', 'ready']) {
    await page.getByRole('button', { name: /My captures/ }).click();
    await page.getByRole('button', { name: new RegExp(`^Research ${status}`) }).click();
    if (status === 'queued') {
      await expect(page.getByText(/Waiting for a Mac processor with COLMAP export enabled/)).toBeVisible();
      await expect(link).toHaveCount(0);
    } else {
      await expect(link).toHaveAttribute('href', '/api/captures/ready/research.zip');
      await expect(link).toContainText('2.0 MB');
    }
  }
});

test('a late upload manifest cannot apply another capture’s COLMAP choice after switching', async ({ page }) => {
  const captures = ['previous', 'next'].map(id => ({
    id, name: id === 'previous' ? 'Original research capture' : 'Other upload',
    status: 'uploading', research_export: Number(id === 'previous'), source_kind: 'photos',
    created_at: 1, updated_at: 1, image_count: 12, uploaded_count: 5,
  }));
  await page.route('**/api/captures', route => route.fulfill({ json: { captures } }));
  await page.route('**/api/health', route => route.fulfill({ json: { processor: true } }));
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/captures/previous', async route => {
    await hold;
    await route.fulfill({ json: { capture: captures[0], images: [] } });
  });
  await page.route('**/api/captures/next', route => route.fulfill({ json: { capture: captures[1], images: [] } }));
  await openStudio(page);
  const open = async (name: RegExp) => {
    await page.getByRole('button', { name: /My captures/ }).click();
    await expect(page.getByRole('heading', { name: '2 captures', exact: true })).toBeVisible();
    await page.getByRole('button', { name }).click();
  };
  const previous = page.waitForRequest('**/api/captures/previous');
  await open(/^Original research capture/);
  await previous;
  // A request can start before React has committed the opening panel.
  // Switch only after the first upload is on screen, with its response still held.
  await expect(page.getByRole('heading', { name: 'Original research capture' })).toBeVisible();
  await expect(page.getByText('Opening your upload…', { exact: true })).toBeVisible();
  await open(/^Other upload/);
  const field = page.getByLabel('Name your capture');
  await expect(field).toHaveValue('Other upload');
  release();
  // The stale handler would have run by the time the new picker finishes preparing all the files.
  await choosePhotos(page);
  await expect(page.getByRole('button', { name: 'Resume & create splat' })).toBeEnabled();
  await expect(field).toHaveValue('Other upload');
  await expect(page.getByText(/This capture includes registered photos/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Start a new capture' }).click();
  await choosePhotos(page);
  await expect(page.getByRole('checkbox', { name: 'Include registered photos and cameras' })).not.toBeChecked();
  await expect(field).toHaveValue('');
});
