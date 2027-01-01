import { test, expect, openStudio, syntheticPly } from './fixtures';

// S22: a phone. `hasTouch` makes the primary pointer coarse, as on a real phone.
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const ready = {
  id: 'phone-capture', name: 'Garden walk', status: 'ready', created_at: 1_765_000_000_000, updated_at: 1_765_000_600_000,
  image_count: 24, uploaded_count: 24, error: null, result_bytes: 3000 * 56, spz_bytes: null, lod_bytes: null,
  ready_at: 1_765_000_600_000, source_kind: 'photos',
};

test('a touch screen gets touch gestures in the viewer hint and the camera buttons', async ({ page }) => {
  await openStudio(page);
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
  await expect(page.getByRole('button', { name: 'Rotate scene' })).toBeEnabled({ timeout: 45000 });
  await expect(page.locator('.viewer-hint .hint-touch')).toBeVisible();
  await expect(page.locator('.viewer-hint .hint-touch')).toHaveText('Drag to orbit · Pinch to zoom · Two-finger drag to pan');
  await expect(page.locator('.viewer-hint .hint-mouse')).toBeHidden();
  await expect(page.getByRole('button', { name: /Take photos/ })).toBeVisible();
});

test('opening a ready capture brings its viewer into view', async ({ page }) => {
  test.setTimeout(90_000);
  const keyErrors: string[] = [];
  page.on('console', message => {
    if (/children with the same key/i.test(message.text())) keyErrors.push(message.text());
  });
  await page.route(url => url.pathname === '/api/captures', route => route.fulfill({ json: { captures: [ready] } }));
  await page.route(url => url.pathname === `/api/captures/${ready.id}/scene`, route => route.fulfill({ body: syntheticPly(3000), contentType: 'application/octet-stream' }));
  await openStudio(page);
  await expect(page.getByRole('button', { name: 'Rotate scene' })).toBeEnabled({ timeout: 45000 });
  await page.getByRole('button', { name: /My captures/ }).click();
  await page.getByRole('button', { name: /^Garden walk/ }).click();
  const viewer = page.getByRole('region', { name: '3D scene preview' });
  await expect(viewer.getByRole('heading', { name: 'Garden walk' })).toBeAttached();
  await expect(viewer).toBeInViewport({ ratio: 0.95 });
  await expect(page.getByRole('button', { name: 'Download capture report' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toHaveCount(1);
  expect(keyErrors).toEqual([]);
});

const fullscreenRefusals = {
  'rejects': () => { Element.prototype.requestFullscreen = () => Promise.reject(new TypeError('Fullscreen is not supported')); },
  'is missing': () => { delete (Element.prototype as Partial<Element>).requestFullscreen; },
};
for (const [refusal, stub] of Object.entries(fullscreenRefusals)) {
  test(`where requestFullscreen ${refusal}, the viewer fills the screen with CSS and the button or Escape leaves`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(stub);
    await openStudio(page);
    const viewer = page.locator('.viewer');
    const fullscreen = page.getByRole('button', { name: 'Fullscreen' });
    const box = () => viewer.evaluate(el => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; });
    const screen = await page.evaluate(() => [0, 0, innerWidth, innerHeight]);
    await fullscreen.click();
    await expect(viewer).toHaveClass(/viewer-expanded/);
    expect(await box()).toEqual(screen);
    await expect(fullscreen).toBeInViewport();
    await fullscreen.click();
    await expect(viewer).not.toHaveClass(/viewer-expanded/);
    await fullscreen.click();
    await expect(viewer).toHaveClass(/viewer-expanded/);
    await page.keyboard.press('Escape');
    await expect(viewer).not.toHaveClass(/viewer-expanded/);
    expect(await box()).not.toEqual(screen);
    expect(errors).toEqual([]);
  });
}
