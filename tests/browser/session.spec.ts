import { test, expect, openStudio, choosePhotos } from './fixtures';

// S22: a session that expires while the Studio is open, as the API (401) or the sign-in gateway in front of it answers.
const answers = {
  'the API answers 401': { status: 401, json: { error: 'Sign in to access your captures.' } },
  'the gateway serves its sign-in page': { status: 200, contentType: 'text/html', body: '<!doctype html><title>Sign in</title><h1>Sign in</h1>' },
  'the gateway redirects to its sign-in page': { status: 302, headers: { location: 'https://gateway.invalid/sign-in' } },
};
for (const [answer, fulfill] of Object.entries(answers)) {
  test(`signed out (${answer}): the Studio offers sign-in and stops retrying`, async ({ page }) => {
    let expired = false;
    let polls = 0;
    await page.route(url => url.pathname === '/api/captures' || url.pathname === '/api/health', route => {
      const captures = new URL(route.request().url()).pathname === '/api/captures';
      if (captures) polls++;
      if (expired) return route.fulfill(fulfill);
      return route.fulfill({ json: captures ? { captures: [] } : { processor: true } });
    });
    await openStudio(page);
    await choosePhotos(page);
    await page.getByLabel('Name your capture').fill('Test capture');
    const create = page.getByRole('button', { name: 'Create 3D splat' });
    await expect(create).toBeEnabled();

    expired = true;
    // Coming back to the tab polls at once, so the expired session shows without waiting for the idle poll.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const notice = page.getByRole('alert').filter({ hasText: 'signed out' });
    await expect(notice).toHaveText('You’re signed out. Sign in to see your captures.Sign in');
    await expect(notice.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await expect(create).toBeDisabled();
    const seen = polls;
    await page.waitForTimeout(3000);
    expect(polls, 'no fast retries while signed out').toBe(seen);
    const signIn = page.waitForRequest(request => request.isNavigationRequest() && new URL(request.url()).pathname === '/');
    await notice.getByRole('link', { name: 'Sign in' }).click();
    await signIn;
  });
}
