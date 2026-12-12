import { test, expect, openStudio, choosePhotos, SAMPLE_SCENE_URL, SAMPLE_FIXTURE_SPLATS, syntheticPly, updateScreenshot } from './fixtures';

test('studio, viewer, guide, photo selection, and mobile layout', async ({ page, network }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await openStudio(page);
  await expect(page.getByRole('heading', { name: 'Places worth keeping.' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create 3D splat' })).toBeDisabled();
  await expect(page.getByText('Processor not connected', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Capture guide' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Ready to capture' }).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await page.getByRole('button', { name: 'My captures' }).click();
  await expect(page.getByRole('heading', { name: 'Your little worlds.' })).toBeVisible();
  await page.getByRole('button', { name: 'Studio', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Rotate scene' })).toBeEnabled({ timeout: 45000 });
  await page.getByRole('button', { name: 'Rotate scene' }).click();
  await expect(page.getByRole('button', { name: 'Pause rotation' })).toBeVisible();
  await page.getByRole('button', { name: 'Pause rotation' }).click({ force: true });
  await page.getByRole('button', { name: 'Reset view' }).click({ force: true });
  if (!updateScreenshot) {
    // The viewer decoded and shows the local fixture, not the remote sample.
    // The label appears once the scene has decoded, which can lag the controls on a loaded machine.
    await expect(page.getByText(`${SAMPLE_FIXTURE_SPLATS / 1000}k splats`)).toBeVisible({ timeout: 45000 });
    expect(network.stubbed).toContain(SAMPLE_SCENE_URL);
  }
  // Only UPDATE_SCREENSHOT=1 (real sample and fonts) replaces the tracked canonical preview.
  await page.screenshot({ path: updateScreenshot ? 'public/screenshot.jpeg' : 'test-results/desktop.jpeg', type: 'jpeg', quality: 90 });
  await choosePhotos(page);
  await expect(page.getByText('12 photos', { exact: false }).first()).toBeVisible();
  await page.getByLabel('Name your capture').fill('Test capture');
  await expect(page.getByRole('button', { name: 'Create 3D splat' })).toBeEnabled();
  await page.getByRole('button', { name: 'Remove fixture-0.png', exact: true }).click();
  await expect(page.getByText('Add 1 more photos to get started.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create 3D splat' })).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: 'test-results/mobile.jpeg', fullPage: true });
  await page.setViewportSize({ width: 1200, height: 750 });
  expect(errors).toEqual([]);
});

test('a queued capture says who runs the processor and what happens next', async ({ page }) => {
  test.setTimeout(120_000);
  const now = Date.now();
  const queued = { id: 'q1', name: 'Kitchen corner', status: 'queued', created_at: now, updated_at: now, image_count: 40, uploaded_count: 40, error: null, result_bytes: null, queued_at: now, source_kind: 'photos' };
  for (const processor of [false, true]) {
    await page.route(url => url.pathname === '/api/captures' || url.pathname === '/api/health', route =>
      route.fulfill({ json: new URL(route.request().url()).pathname === '/api/captures' ? { captures: [queued] } : { processor } }));
    await openStudio(page);
    const note = page.locator('.processor-note');
    await expect(note).toContainText(processor ? 'Processor connected' : 'Processor not connected');
    await expect(page.locator('.intro')).toContainText('This site’s operator can access the photos and videos you upload.');
    await expect(note).toContainText('a computer with a graphics card (GPU), run by this site’s operator');
    await expect(page.getByRole('button', { name: 'Rotate scene' })).toBeEnabled({ timeout: 45000 });
    await page.getByRole('button', { name: 'My captures' }).click();
    await page.locator('.capture-row').first().click();
    await expect(page.getByRole('heading', { name: 'Kitchen corner' })).toBeVisible();
    await expect(page.locator('.stage-list .current')).toContainText(processor
      ? 'The processor takes turns between accounts with captures waiting.'
      : 'No processor is connected right now. Processing starts on its own when this site’s operator connects one.');
    await page.unrouteAll();
  }
});

test('the viewer can be orbited, zoomed and reset from the keyboard (R4.4)', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await openStudio(page);
  // The sample scene's canvas exists once the page has hydrated.
  await expect(page.getByRole('application', { name: /Interactive 3D scene/ })).toBeAttached({ timeout: 30000 });
  await page.getByLabel('Open an existing splat').setInputFiles({ name: 'keyboard.ply', mimeType: 'application/octet-stream', buffer: syntheticPly(3000) });
  const canvas = page.getByRole('application', { name: 'Interactive 3D scene: keyboard' });
  await expect(canvas).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reset view' })).toBeEnabled({ timeout: 45000 });
  await expect(canvas).toHaveAttribute('aria-describedby', /.+/);
  // Reach the canvas by tabbing, as a keyboard user would, so it gets :focus-visible.
  for (let i = 0; i < 80 && !(await canvas.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(canvas).toBeFocused();
  await expect(page.locator('.viewer-hint')).toContainText('Arrow keys orbit');
  const pixels = () => canvas.screenshot();
  // Let the first sort settle: two screenshots in a row agree.
  let start = await pixels();
  await expect.poll(async () => { const now = await pixels(); const same = now.equals(start); start = now; return same; }, { timeout: 15000 }).toBe(true);
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('+');
  await expect.poll(async () => (await pixels()).equals(start), { timeout: 15000 }).toBe(false);
  // Arrow and Page keys must turn the scene, not scroll the page: make sure the page could scroll down first.
  await page.setViewportSize({ width: 1200, height: 420 });
  await canvas.evaluate(el => el.scrollIntoView({ block: 'start' }));
  const before = await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY, room: document.documentElement.scrollHeight - window.innerHeight - window.scrollY }));
  expect(before.room).toBeGreaterThan(100);
  for (const key of ['ArrowDown', 'PageDown', 'ArrowRight']) await page.keyboard.press(key);
  await page.waitForTimeout(500); // keyboard scrolling is animated, so an unprevented key moves the page only after a moment
  expect(await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual({ x: before.x, y: before.y });
  await page.setViewportSize({ width: 1200, height: 750 }); // the config size, so the reset frame matches the start
  await page.keyboard.press('Home');
  await expect.poll(async () => (await pixels()).equals(start), { timeout: 15000 }).toBe(true);
  expect(errors).toEqual([]);
});

test('leaving the Studio while its scene loads raises no error', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await openStudio(page);
  // Each tab change disposes the viewer the moment its canvas exists, with the scene still loading and sorting.
  for (let i = 0; i < 10; i++) {
    await expect(page.getByRole('application', { name: /Interactive 3D scene/ })).toBeAttached({ timeout: 30000 });
    await page.getByRole('button', { name: 'My captures' }).click();
    await expect(page.getByRole('heading', { name: 'Your little worlds.' })).toBeVisible();
    await page.getByRole('button', { name: 'Studio', exact: true }).click();
  }
  // Enabled only once the last scene loaded with no error shown.
  await expect(page.getByRole('button', { name: 'Rotate scene' })).toBeEnabled({ timeout: 45000 });
  // Outlasts the viewer's 3 s wait for Spark, so a late rejection from an earlier teardown still fails the test.
  await page.waitForTimeout(3500);
  expect(errors).toEqual([]);
});
