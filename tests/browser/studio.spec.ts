import { test, expect } from '@playwright/test';

test('studio, viewer, guide, photo selection, and mobile layout', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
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
  await page.screenshot({ path: 'public/screenshot.jpeg', type: 'jpeg', quality: 90 });
  const png = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 32;
    const context = canvas.getContext('2d')!; context.fillStyle = '#74856a'; context.fillRect(0, 0, 32, 32);
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
  await page.getByLabel('Choose capture photos').setInputFiles(Array.from({ length: 12 }, (_, i) => ({ name: `fixture-${i}.png`, mimeType: 'image/png', buffer: png })));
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

/** A small, asymmetric Gaussian PLY, so a keyboard test does not depend on the remote sample scene. */
function syntheticPly(count: number) {
  const names = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const body = new Float32Array(count * names.length);
  let state = 7;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let i = 0; i < count; i++) {
    const arm = i % 3; // three coloured clusters at different places, so any turn changes the picture
    const row = [arm * 2 - 2 + next() * 0.6, next() * 0.6 + arm * 0.5, next() * 0.6, arm === 0 ? 1.5 : -1, arm === 1 ? 1.5 : -1, arm === 2 ? 1.5 : -1, 4, -3.5, -3.5, -3.5, 1, 0, 0, 0];
    body.set(row, i * names.length);
  }
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n${names.map(name => `property float ${name}\n`).join('')}end_header\n`;
  return Buffer.concat([Buffer.from(header, 'ascii'), Buffer.from(body.buffer)]);
}

test('the viewer can be orbited, zoomed and reset from the keyboard (R4.4)', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  // The sample scene's canvas exists once the page has hydrated (the sample itself may not load offline).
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
