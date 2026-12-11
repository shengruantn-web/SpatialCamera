import { defineConfig } from '@playwright/test';

const ci = !!process.env.CI;
// PLAYWRIGHT_PORT gives the suite its own dev server, e.g. next to another checkout's server on 3000.
const port = Number(process.env.PLAYWRIGHT_PORT ?? 3000);
// The suite's own server binds 127.0.0.1, but a plain `npm run dev` binds `localhost`, which may be ::1.
// Playwright checks `localhost` on both addresses, so a server already on the port is always found.
const baseURL = `http://localhost:${port}`;

export default defineConfig({
  testDir: './tests/browser', workers: 1, timeout: 60_000,
  forbidOnly: ci, retries: ci ? 1 : 0,
  reporter: ci ? [['list'], ['github'], ['html', { open: 'never' }]] : 'list',
  webServer: {
    // The seed puts a shared capture in the server's local state (tests/browser/seed.mjs), for the share page specs.
    command: `node tests/browser/seed.mjs && npm run dev -- --host 127.0.0.1 --port ${port}`, url: baseURL, timeout: 120_000,
    // Reuse only a developer's own `npm run dev` on the default port. In CI, or on a port chosen with
    // PLAYWRIGHT_PORT, a server already listening may be another checkout's code: fail instead of testing it.
    reuseExistingServer: !ci && !process.env.PLAYWRIGHT_PORT,
  },
  use: { baseURL, browserName: 'chromium', channel: process.env.PLAYWRIGHT_CHANNEL, viewport: { width: 1200, height: 750 }, trace: 'on-first-retry', launchOptions: { args: ['--enable-unsafe-swiftshader'] } },
});
