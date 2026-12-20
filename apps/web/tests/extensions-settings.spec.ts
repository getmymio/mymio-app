import {expect, test, type Route} from '@playwright/test';
import {HEART, mockHeart} from './heart-fixture';

const live = process.env.MYMIO_LIVE_TEST_PREFIX ?? '';
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'X-Mymio-Launchpad',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};
const extension = (id: string, name: string, open_path: string) => ({
  id, name, open_path, status: 'available', version: null, restart_required: false,
  description: `Open the ${name} workspace.`,
  repository: `https://github.com/getmymio/mymio-${id}`,
  website: `https://getmymio.github.io/addons/#${id}`,
  message: null,
});
const list = [
  extension('facecast-v1', 'Facecast V1', '/live/facecast/index.html'),
  extension('facecast-v2', 'Facecast V2', '/live/facecast-v2/index.html'),
  extension('launchpad', 'Launchpad', '/live/launchpad/board/'),
  extension('studio', 'Studio', '/studio/editor/'),
  extension('trivioza', 'Trivioza', '/live/trivioza/'),
  extension('akustia', 'Akustia', '/live/akustia/'),
];
const fulfill = (route: Route, json?: unknown, status = 200) => route.fulfill({headers, json, status});

test('opens Add-ons from My Voices and adds only the installed shortcut', async ({page}) => {
  const heart = await mockHeart(page, {interfaceMode: 'simple'});
  heart.profiles.push({id: 'existing-voice', name: 'My existing voice', reference_id: 'ref-test', checkpoint_id: 'omnivoice', speed: 1});
  let downloads = 0;
  let readings = 0;
  await page.route(`${HEART}/api/extensions`, route => fulfill(route, {extensions: list.map(item => {
    if (item.id === 'launchpad') return {...item, status: 'bundled', open_available: true};
    if (item.id === 'studio') return {...item, status: 'installing', open_available: true, version: 'v1.0.0'};
    if (item.id === 'facecast-v1') return {...item, status: 'error', open_available: true, message: 'The update download could not finish.'};
    if (item.id === 'trivioza') return {...item, status: 'installed', open_available: true, restart_required: true, version: 'v1.0.0'};
    if (item.id !== 'facecast-v2' || !downloads) return item;
    return ++readings === 1 ? {...item, status: 'installing'} : {...item, status: 'installed', version: 'v1.0.0'};
  })}));
  await page.route(`${HEART}/api/extensions/*/install`, async route => {
    if (route.request().method() === 'OPTIONS') return fulfill(route, undefined, 204);
    expect(route.request().method()).toBe('POST');
    expect(route.request().url()).toBe(`${HEART}/api/extensions/facecast-v2/install`);
    expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
    downloads++;
    return fulfill(route, {status: 'installing'}, 202);
  });

  await page.goto(`${live}/voices/`);
  await expect(page.getByRole('heading', {name: 'My existing voice', exact: true})).toBeVisible();
  const navigation = page.getByRole('navigation', {name: 'Main navigation'});
  const addons = navigation.getByRole('link', {name: 'Add-ons', exact: true});
  await expect(addons).toHaveAttribute('href', `${live}/addons/`);
  await expect(page.getByLabel('Switch Mymio app', {exact: true})).toHaveCount(0);
  await expect(navigation.getByRole('link', {name: 'Studio', exact: true})).toHaveAttribute('href', '/studio/editor/');
  await expect(navigation.getByRole('link', {name: 'Launchpad', exact: true})).toHaveCount(0);
  await expect(navigation.getByRole('link', {name: 'Facecast V1', exact: true})).toHaveAttribute('href', '/live/facecast/index.html');
  await expect(navigation.getByRole('link', {name: /^(Facecast V2|Trivioza|Akustia)$/})).toHaveCount(0);
  await addons.click();
  await expect(addons).toHaveAttribute('aria-current', 'page');
  const pane = page.getByRole('region', {name: 'Manage add-ons'});
  await expect(pane.getByRole('heading', {name: 'Your add-ons'})).toBeVisible();
  await expect(pane.getByRole('heading', {name: 'Available to install'})).toBeVisible();
  await expect(pane.getByRole('listitem')).toHaveCount(list.length - 2);
  await expect(pane.getByRole('listitem', {name: 'Facecast V1', exact: true}).getByRole('status')).toHaveText('Update failed');
  await expect(pane.getByRole('link', {name: 'Open Trivioza', exact: true})).toHaveCount(0);
  const selected = pane.getByRole('listitem', {name: 'Facecast V2', exact: true});
  await selected.getByLabel('Details for Facecast V2', {exact: true}).click();
  await expect(selected.getByRole('link', {name: 'About Facecast V2'})).toHaveAttribute('href', list[1].website);
  await expect(selected.getByRole('link', {name: 'Facecast V2 on GitHub'})).toHaveAttribute('href', list[1].repository);
  await expect(pane.getByRole('link', {name: 'Open Launchpad'})).toHaveCount(0);
  expect(downloads).toBe(0);

  const install = selected.getByRole('button', {name: 'Install Facecast V2', exact: true});
  await install.focus();
  await install.press('Enter');
  await expect(selected.getByRole('status')).toHaveText('Installing');
  await expect(navigation.getByRole('link', {name: 'Facecast V2', exact: true})).toHaveCount(0);
  await expect(selected.getByRole('status')).toHaveText('Installed · v1.0.0');
  const open = selected.getByRole('link', {name: 'Open Facecast V2'});
  await expect(open).toHaveAttribute('href', '/live/facecast-v2/index.html');
  await expect(open).toBeFocused();
  await expect(navigation.getByRole('link', {name: 'Facecast V2', exact: true})).toHaveAttribute('href', '/live/facecast-v2/index.html');
  await expect(pane.getByRole('button', {name: 'Install Akustia', exact: true})).toBeEnabled();
  expect(downloads).toBe(1);
});

test('preserves the legacy Settings bookmark and keeps restart-required installs out of navigation', async ({page}) => {
  await mockHeart(page, {interfaceMode: 'simple'});
  let downloads = 0;
  await page.route(`${HEART}/api/extensions`, route => fulfill(route, {extensions: list.map(item => item.id !== 'studio' ? item
    : downloads === 1 ? {...item, status: 'error', message: 'The package download could not finish.'}
      : downloads === 2 ? {...item, status: 'installed', version: 'v1.0.0', open_available: true, restart_required: true} : item)}));
  await page.route(`${HEART}/api/extensions/studio/install`, route => {
    if (route.request().method() === 'OPTIONS') return fulfill(route, undefined, 204);
    downloads++;
    return fulfill(route, {status: 'installing'}, 202);
  });
  await page.goto(`${live}/settings/#extensions`);
  const settings = page.getByRole('navigation', {name: 'Settings sections'});
  await expect(settings.getByRole('link', {name: /^(Extensions|Add-ons)$/})).toHaveCount(0);
  await expect(page.getByRole('heading', {name: 'Add-ons', exact: true})).toBeFocused();
  const pane = page.getByRole('region', {name: 'Manage add-ons'});
  const studio = pane.getByRole('listitem', {name: 'Studio', exact: true});
  await studio.getByRole('button', {name: 'Install Studio', exact: true}).click();
  await expect(studio.getByRole('alert')).toHaveText('The package download could not finish.');
  await studio.getByRole('button', {name: 'Try again Studio', exact: true}).click();
  await expect(studio.getByRole('status')).toHaveText('Restart required · v1.0.0');
  await expect(studio.getByText('Restart Yap! to use the downloaded build.')).toBeVisible();
  await expect(studio.getByRole('link', {name: 'Open Studio'})).toHaveCount(0);
  await expect(page.getByRole('navigation', {name: 'Main navigation'}).getByRole('link', {name: 'Studio', exact: true})).toHaveCount(0);
});

test('keeps the directory reachable when shortcuts are hidden and remembers the choice', async ({page}) => {
  await mockHeart(page, {interfaceMode: 'simple'});
  await page.goto(`${live}/voices/`);
  const navigation = page.getByRole('navigation', {name: 'Main navigation'});
  const studio = navigation.getByRole('link', {name: 'Studio', exact: true});
  const addons = navigation.getByRole('link', {name: 'Add-ons', exact: true});
  await expect(studio).toBeVisible();
  await navigation.getByRole('button', {name: 'Hide installed add-ons'}).click();
  await expect(studio).toBeHidden();
  await expect(addons).toBeVisible();
  await addons.click();
  await expect(page.getByRole('region', {name: 'Manage add-ons'})).toBeVisible();
  await page.reload();
  await expect(navigation.getByRole('button', {name: 'Show installed add-ons'})).toBeVisible();
  await expect(studio).toBeHidden();
  await navigation.getByRole('button', {name: 'Show installed add-ons'}).click();
  await expect(studio).toHaveAttribute('href', '/studio/editor/');
});

test('offers the catalog before any add-ons are installed without adding unusable shortcuts', async ({page}) => {
  await mockHeart(page, {interfaceMode: 'simple'});
  await page.route(`${HEART}/api/extensions`, route => fulfill(route, {extensions: list}));
  await page.goto(`${live}/voices/`);
  const navigation = page.getByRole('navigation', {name: 'Main navigation'});
  await navigation.getByRole('link', {name: 'Add-ons', exact: true}).click();
  const pane = page.getByRole('region', {name: 'Manage add-ons'});
  await expect(pane.getByRole('heading', {name: 'Available to install'})).toBeVisible();
  await expect(pane.getByRole('listitem')).toHaveCount(list.length - 2);
  await expect(pane.getByRole('button', {name: 'Install Studio', exact: true})).toBeEnabled();
  await expect(navigation.getByRole('link', {name: /^(Studio|Launchpad|Facecast V1|Facecast V2|Trivioza|Akustia)$/})).toHaveCount(0);
  await expect(pane.getByRole('link', {name: /^Open /})).toHaveCount(0);
  await page.getByRole('button', {name: 'Show me how', exact: true}).click();
  const walkthrough = page.locator('.screen-tour');
  await expect(walkthrough).toHaveAttribute('data-tour', 'menu-addons');
  await expect(walkthrough.locator('[data-tool-art="addon-directory"]')).toBeVisible();
});

test('shows download progress and can stop an add-on update while the current version stays open', async ({page}) => {
  await mockHeart(page, {interfaceMode:'simple'});
  let cancelled = false;
  await page.route(`${HEART}/api/extensions`, route => fulfill(route, {extensions:list.map(item => item.id === 'studio'
    ? {...item, status:cancelled ? 'installed' : 'installing', version:'1.2.3', open_available:true,
      message:cancelled ? 'Installation stopped. You can try again when ready.' : 'Downloading the extension…',
      installation:cancelled ? null : {phase:'downloading', downloaded_bytes:32, total_bytes:128, can_cancel:true}}
    : item)}));
  await page.route(`${HEART}/api/extensions/studio/cancel`, route => {
    if (route.request().method() === 'OPTIONS') return fulfill(route, undefined, 204);
    expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
    cancelled = true;
    return fulfill(route, {status:'cancelling'}, 202);
  });
  await page.goto(`${live}/addons/`);
  const studio = page.getByRole('listitem', {name:'Studio',exact:true});
  await expect(studio.getByRole('progressbar', {name:'Downloading Studio'})).toHaveAttribute('value','32');
  await expect(studio.getByRole('link', {name:'Open Studio'})).toBeVisible();
  await studio.getByRole('button', {name:'Cancel installation of Studio'}).click();
  await expect(studio.getByText('Installation stopped. You can try again when ready.')).toBeVisible();
  await expect(studio.getByRole('link', {name:'Open Studio'})).toBeVisible();
  await expect(studio.getByRole('progressbar')).toHaveCount(0);
});
