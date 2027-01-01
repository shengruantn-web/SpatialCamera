import type { Page } from '@playwright/test';
// The shared fixture keeps the run offline (local sample scene, no fonts, other hosts blocked).
import { test, expect, openStudio } from './fixtures';

/**
 * S16 (R5.5, spec §7.15): the "View in VR" button against a stubbed `navigator.xr`, so no headset is needed.
 * The stubs stand in for the browser's WebXR objects only; three.js and Spark run unchanged.
 */

/** A small Gaussian PLY, so the test does not depend on the remote sample scene. */
function syntheticPly(count: number) {
  const names = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const body = new Float32Array(count * names.length);
  let state = 11;
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let i = 0; i < count; i++) body.set([next() * 2 - 1, next() * 2 - 1, next() * 2 - 1, 1, -1, -1, 4, -3.5, -3.5, -3.5, 1, 0, 0, 0], i * names.length);
  const header = `ply\nformat binary_little_endian 1.0\nelement vertex ${count}\n${names.map(name => `property float ${name}\n`).join('')}end_header\n`;
  return Buffer.concat([Buffer.from(header, 'ascii'), Buffer.from(body.buffer)]);
}

type XrStub = 'absent' | 'refuse' | 'session';
type XrLog = { requests: number; activated: boolean[]; frames: number; sessions: { ended: boolean }[] };

/**
 * Installs the stub before any page script runs. `absent`: no WebXR at all. `refuse`: VR is reported but every
 * request is refused. `session`: requests get a fake immersive session whose frames carry a two-eye pose.
 */
async function stubXr(page: Page, mode: XrStub) {
  await page.addInitScript((mode: XrStub) => {
    if (mode === 'absent') { Object.defineProperty(navigator, 'xr', { configurable: true, value: undefined }); return; }
    const log: XrLog = { requests: 0, activated: [], frames: 0, sessions: [] };
    Object.assign(window, { __xr: log });
    const identity = (x: number) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1]);
    // 90° vertical field of view, square eyes, near 0.1, far 100 (column-major, as WebXR gives it).
    const projection = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -100.1 / 99.9, -1, 0, 0, -20 / 99.9, 0]);
    const views = [{ eye: 'left', projectionMatrix: projection, transform: { matrix: identity(-0.03) } }, { eye: 'right', projectionMatrix: projection, transform: { matrix: identity(0.03) } }];
    class FakeSession extends EventTarget {
      ended = false;
      renderState: Record<string, unknown> = { baseLayer: null };
      inputSources = [];
      visibilityState = 'visible';
      enabledFeatures = ['local'];
      updateRenderState(state: Record<string, unknown>) { Object.assign(this.renderState, state); }
      async requestReferenceSpace() { return {}; }
      requestAnimationFrame(callback: (time: number, frame: unknown) => void) {
        return window.requestAnimationFrame(time => {
          if (this.ended) return;
          callback(time, { session: this, getViewerPose: () => { log.frames++; return { transform: { matrix: identity(0) }, views }; }, getPose: () => null });
        });
      }
      cancelAnimationFrame(id: number) { window.cancelAnimationFrame(id); }
      end() {
        if (this.ended) return Promise.reject(new DOMException('The session has already ended.', 'InvalidStateError'));
        this.ended = true;
        return new Promise<void>(resolve => setTimeout(() => { this.dispatchEvent(new Event('end')); resolve(); }));
      }
    }
    // three.js falls back to XRWebGLLayer without XRWebGLBinding; framebuffer null draws to the canvas.
    Reflect.deleteProperty(window, 'XRWebGLBinding');
    Object.assign(window, {
      XRWebGLLayer: class {
        framebuffer = null; framebufferWidth = 1600; framebufferHeight = 800; ignoreDepthValues = true; fixedFoveation = 0;
        getViewport(view: { eye: string }) { return { x: view.eye === 'right' ? 800 : 0, y: 0, width: 800, height: 800 }; }
      },
    });
    WebGL2RenderingContext.prototype.makeXRCompatible = () => Promise.resolve();
    const xr = {
      isSessionSupported: async (sessionMode: string) => sessionMode === 'immersive-vr',
      requestSession: async () => {
        log.requests++;
        log.activated.push(Boolean(navigator.userActivation?.isActive));
        if (mode === 'refuse') throw new DOMException('The user denied permission.', 'NotAllowedError');
        const session = new FakeSession();
        log.sessions.push(session);
        return session;
      },
    };
    Object.defineProperty(navigator, 'xr', { configurable: true, value: xr });
  }, mode);
}

/** Opens the Studio with a local scene and waits until it is on screen. */
async function openScene(page: Page, name: string) {
  await page.getByLabel('Open an existing splat').setInputFiles({ name: `${name}.ply`, mimeType: 'application/octet-stream', buffer: syntheticPly(2000) });
  await expect(page.getByRole('application', { name: `Interactive 3D scene: ${name}` })).toBeVisible({ timeout: 45000 });
  await expect(page.getByRole('button', { name: 'Reset view' })).toBeEnabled({ timeout: 45000 });
}

async function start(page: Page, mode: XrStub) {
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(error.message));
  // Spark reports initialisation errors with alert(); there must be none.
  page.on('dialog', dialog => { problems.push(`dialog: ${dialog.message()}`); void dialog.dismiss(); });
  await stubXr(page, mode);
  await openStudio(page); // waits for hydration, so the first click is not lost
  await expect(page.getByRole('application', { name: /Interactive 3D scene/ })).toBeAttached({ timeout: 30000 });
  await openScene(page, 'vr');
  return problems;
}

const xrLog = (page: Page) => page.evaluate(() => {
  const { requests, activated, frames, sessions } = (window as unknown as { __xr: XrLog }).__xr;
  return { requests, activated, frames, sessions: sessions.map(({ ended }) => ({ ended })) };
});
/** The viewer's VR status line (the loading messages are other status regions). */
const status = (page: Page) => page.locator('.viewer p[role="status"]');

test('without WebXR there is no VR button', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = await start(page, 'absent');
  await expect(page.getByRole('button', { name: 'Fullscreen' })).toBeVisible();
  await expect(page.getByRole('button', { name: /VR/ })).toHaveCount(0);
  expect(problems).toEqual([]);
});

test('a refused VR request is announced and the button stays usable', async ({ page }) => {
  test.setTimeout(120_000);
  const problems = await start(page, 'refuse');
  const button = page.getByRole('button', { name: 'View in VR' });
  await expect(button).toBeVisible({ timeout: 15000 });
  // A real button: focusable and pressed from the keyboard.
  await button.focus();
  await page.keyboard.press('Enter');
  await expect(status(page)).toHaveText(/VR could not start/, { timeout: 15000 });
  await expect(status(page)).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(button).not.toHaveAttribute('aria-disabled', 'true');
  const log = await xrLog(page);
  expect(log.requests).toBe(1);
  expect(log.activated).toEqual([true]); // requested with the key press's user activation
  // A new scene clears the stale failure.
  await openScene(page, 'next');
  await expect(status(page)).toHaveText('');
  expect(problems).toEqual([]);
});

test('a VR session enters, exits and ends on the headset, a scene change and a lost context', async ({ page }) => {
  test.setTimeout(180_000);
  const problems = await start(page, 'session');
  const canvas = page.getByRole('application', { name: /Interactive 3D scene/ });
  const size = () => canvas.evaluate(el => `${(el as HTMLCanvasElement).width}x${(el as HTMLCanvasElement).height}`);
  const desktop = await size();
  const enter = async (count: number) => {
    await page.getByRole('button', { name: 'View in VR' }).click();
    await expect(page.getByRole('button', { name: 'Exit VR' })).toBeVisible({ timeout: 15000 });
    await expect(status(page)).toHaveText(/Viewing in VR/);
    expect((await xrLog(page)).sessions.length).toBe(count);
    // The VR loop draws the headset's frames, at the layer's size.
    const frames = (await xrLog(page)).frames;
    await expect.poll(async () => (await xrLog(page)).frames, { timeout: 15000 }).toBeGreaterThan(frames + 2);
    expect(await size()).toBe('1600x800');
  };
  const left = async (count: number) => {
    await expect(status(page)).toHaveText('Left VR.', { timeout: 15000 });
    const log = await xrLog(page);
    expect(log.sessions.length).toBe(count);
    expect(log.sessions.every(session => session.ended)).toBe(true);
    // No loop keeps drawing headset frames after the session.
    const frames = log.frames;
    await page.waitForTimeout(500);
    expect((await xrLog(page)).frames).toBe(frames);
  };

  // The button.
  await expect(page.getByRole('button', { name: 'View in VR' })).toBeVisible({ timeout: 15000 });
  await enter(1);
  await page.getByRole('button', { name: 'Exit VR' }).click();
  await left(1);
  await expect(page.getByRole('button', { name: 'View in VR' })).toBeVisible();
  // The desktop view is back at its own size, and the keyboard still reaches it.
  await expect.poll(size).toBe(desktop);
  await canvas.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(canvas).toBeFocused();
  await expect(page.getByRole('button', { name: 'Reset view' })).toBeEnabled();

  // The headset's own exit.
  await enter(2);
  await page.evaluate(() => (window as unknown as { __xr: { sessions: { end(): Promise<void> }[] } }).__xr.sessions[1].end());
  await left(2);
  await expect.poll(size).toBe(desktop);

  // A new scene ends VR; the button returns for the new scene.
  await enter(3);
  await openScene(page, 'other');
  await left(3);
  await expect(page.getByRole('button', { name: 'View in VR' })).toBeVisible();

  // A lost WebGL context ends VR, and the lost-context message replaces the button.
  await enter(4);
  await canvas.evaluate(el => (el as HTMLCanvasElement).getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext());
  await left(4);
  await expect(page.getByRole('button', { name: /VR/ })).toHaveCount(0);

  expect(problems).toEqual([]);
});
