import { expect, test } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

test('Clip Farm connects from a desktop client file, recovers a blocked sign-in, and disconnects', async ({ page }) => {
  const root = HEART + '/api/studio/video';
  const connection = root + '/youtube/';
  const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=mock';
  const credentials = { installed: { client_id: 'test.apps.googleusercontent.com', client_secret: 'private-client' } };
  let account = { configured: false, connected: false, channel_id: '', channel_title: '', persistent: true,
    message: '', pending: false };
  const mutations: string[] = [];
  await mockHeart(page);
  await page.addInitScript(() => { window.open = () => null; });
  await page.route(root + '/sources', route => route.fulfill({ json: { sources: [] } }));
  await page.route(root + '/clip-exports*', route => route.fulfill({ json: { total: 0, exports: [] } }));
  await page.route(root + '/clip-week', route => route.fulfill({ json: { items: [] } }));
  await page.route(connection + '{status,config,connect,disconnect}', route => {
    const request = route.request();
    const action = request.url().slice(connection.length);
    if (action !== 'status') {
      expect(request.method()).toBe('POST');
      expect(request.headers()['x-mymio-youtube']).toBe('1');
      mutations.push(action);
    }
    if (action === 'config') {
      expect(request.postDataJSON()).toEqual(credentials);
      account.configured = true;
    }
    if (action === 'connect') {
      account.pending = true;
      return route.fulfill({ json: { ...account, auth_url: authUrl } });
    }
    if (action === 'disconnect') {
      account = { ...account, pending: false, connected: false, channel_id: '', channel_title: '' };
    }
    return route.fulfill({ json: account });
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY ?? '/studio/editor/') + '?tool=video');
  await page.getByRole('button', { name: 'Clip Farm', exact: true }).click();
  await page.getByRole('button', { name: /Prepare my week/i }).click();
  const setup = page.getByRole('region', { name: 'YouTube connection' });
  const summary = page.locator('summary').filter({ hasText: /Connect YouTube/i });
  await expect(summary).toBeVisible();
  if (!await setup.isVisible()) await summary.click();
  const input = setup.getByLabel('Desktop OAuth client JSON');
  await expect(setup.getByText('One-time Google setup')).toBeVisible();
  await expect(setup.getByRole('link',{name:'Google Personal setup'})).toHaveAttribute('href',/overview\/personal/);
  await setup.getByText(/Already using External/).click();
  await expect(setup.getByRole('link',{name:'Create a desktop client'})).toHaveAttribute('href',/auth\/clients/);
  await input.setInputFiles({ name:'web.json',mimeType:'application/json',buffer:Buffer.from('{"web":{}}') });
  await expect(setup.getByRole('alert')).toContainText('Web application');
  expect(mutations).toHaveLength(0);
  await input.setInputFiles({ name: 'wrong.json', mimeType: 'application/json', buffer: Buffer.alloc(20000) });
  await expect(setup.getByRole('alert')).toContainText('16 KB');
  expect(mutations).toHaveLength(0);
  await input.setInputFiles({ name: 'client.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(credentials)) });
  await expect(setup.getByText('Sign in with Google')).toBeVisible();
  await setup.getByRole('button', { name: 'Connect YouTube' }).click();
  await expect(setup.getByRole('link', { name: 'Continue on Google' })).toHaveAttribute('href', authUrl);
  account = { ...account, connected: true, pending: false, channel_id: 'UCdemo', channel_title: 'Demo channel' };
  await expect(setup.getByText('Demo channel')).toBeVisible();
  await expect(setup).not.toContainText('private-client');
  await setup.getByRole('button', { name: 'Disconnect' }).click();
  await expect(setup.getByRole('button', { name: 'Connect YouTube' })).toBeVisible();
  expect(mutations).toEqual(['config', 'connect', 'disconnect']);
});
