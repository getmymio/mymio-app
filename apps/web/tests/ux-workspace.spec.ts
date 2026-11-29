import { expect, test } from '@playwright/test';
import { HEART, mockHeart } from './heart-fixture';

const workspace=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const voices=workspace+'/voices/';

for(const action of ['help','collapse'] as const){
  test(`keeps ${action} usable when its visible control finishes becoming interactive`,async({page})=>{
    await mockHeart(page);
    // Local navigation/help must work even when the backend is unavailable.
    await page.route(`${HEART}/api/health`,route=>route.abort('connectionrefused'));
    let release!:()=>void;
    const scripts=new Promise<void>(resolve=>{release=resolve;});
    await page.route('**/_next/**',async route=>{
      if(new URL(route.request().url()).pathname.endsWith('.js'))await scripts;
      await route.continue();
    });
    await page.goto(voices,{waitUntil:'commit'});
    const trigger=page.getByRole('complementary',{name:'Workspace navigation',exact:true}).getByRole('button',{name:action==='help'?'Help and getting started':'Collapse navigation',exact:true});
    await expect(trigger).toBeVisible();
    const interactiveBeforeSetup=await trigger.isEnabled();
    const activate=async()=>{if(action==='help'){await trigger.focus();await trigger.press('Enter');}else await trigger.click();};
    try{
      // This native details menu and its ordinary links remain usable in SSR.
      const chooser=page.locator('summary[aria-label="Switch Mymio app"]');
      await chooser.click();
      const apps=page.getByRole('navigation',{name:'Choose Mymio app',exact:true});
      await expect(apps.getByRole('link',{name:'Mymio Studio',exact:true})).toBeVisible();
      await expect(apps.getByRole('link',{name:'Mymio Live',exact:true})).toHaveAttribute('href',/\/live\/voices\/$/);
      await chooser.click();
      if(interactiveBeforeSetup)await activate();
    }finally{release();}
    await expect(page.getByRole('status').filter({hasText:'Heart is offline.'})).toBeVisible();
    if(!interactiveBeforeSetup){await expect(trigger).toBeEnabled();await activate();}
    if(action==='help'){
      await expect(page.getByRole('dialog',{name:'Getting started',exact:true})).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
    }else{
      await expect(page.getByRole('button',{name:'Expand navigation',exact:true})).toBeVisible();
      await expect.poll(()=>page.evaluate(()=>localStorage.getItem('mymio-nav-collapsed'))).toBe('true');
    }
  });
}

test('keeps Heart connected and the last loaded voice collection when one resource fails, then retries', async ({ page }) => {
  const heart = await mockHeart(page);
  heart.profiles.push({ id: 'voice-known', name: 'My existing storyteller', reference_id: 'ref-test', checkpoint_id: 'omnivoice', speed: 1 });
  let unavailable = false;
  await page.route(`${HEART}/api/profiles`, async route => {
    if (!unavailable) { await route.fallback(); return; }
    await route.fulfill({ status: 503, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify({ detail: 'Profiles unavailable.' }) });
  });
  await page.goto(voices);
  await expect(page.getByRole('heading', { name: 'My existing storyteller', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh connection', exact: true })).toBeEnabled();
  unavailable = true;
  await page.getByRole('button', { name: 'Refresh connection', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'voice profiles could not be refreshed' })).toBeVisible();
  await expect(page.locator('.topbar').getByRole('status').filter({hasText:/^Connected$/})).toBeVisible();
  await expect(page.getByRole('heading', { name: 'My existing storyteller', exact: true })).toBeVisible();
  unavailable = false;
  await page.getByRole('button', { name: 'Retry loading', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'could not be refreshed' })).toHaveCount(0);
  await expect(page.getByRole('status').filter({hasText:'Heart is offline.'})).toHaveCount(0);
});

test('opens help as a keyboard modal and returns focus to its trigger on Escape', async ({ page }) => {
  await mockHeart(page);
  await page.goto(voices);
  const trigger = page.getByRole('button', { name: 'Help and getting started', exact: true });
  await expect(trigger).toBeEnabled();
  await trigger.focus(); await trigger.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Getting started', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Close help', exact: true })).toBeFocused();
  const lastControl=workspace?dialog.getByRole('link',{name:'Open Mymio Studio'}):dialog.getByRole('button',{name:'Got it',exact:true});
  await lastControl.focus();
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Close help', exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(lastControl).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('keeps named navigation usable when collapsed, including the saved preference on mobile', async ({ page }, testInfo) => {
  await mockHeart(page);
  await page.goto(voices);
  await page.getByRole('button', { name: 'Collapse navigation', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Expand navigation', exact: true })).toBeVisible();
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.getByRole('link', { name: 'Streamer', exact: true }).click();
  await expect(page).toHaveURL(/\/streamer\//);
  await expect(page.getByRole('link', { name: 'Streamer', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole('link', { name: 'My voices', exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('link', { name: 'My voices', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'My voices.', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'More tools and settings' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Help and getting started', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Getting started', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Got it', exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath('voices-mobile-returning-navigation.png'), fullPage: true });
});

test('provides keyboard skip navigation and an actionable first-voice path', async ({ page }) => {
  await mockHeart(page);
  await page.goto(voices);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();
  const guide = page.getByRole('list',{name:'Create your first voice'});
  await expect(guide.getByRole('listitem')).toHaveCount(3);
  await expect(guide.locator('[aria-current=step]')).toContainText('Save your voice');
  const capture = page.getByRole('link',{name:'Choose a voice source'});
  await capture.click();
  await expect(page.locator('#add-voice-sources')).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Save voice profile', exact: true })).toBeDisabled();
});

test('locks submitted goal fields until saving finishes so edits cannot be silently cleared', async ({ page }) => {
  const heart = await mockHeart(page);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  await page.route(`${HEART}/api/streamer/goals`, async route => {
    if (route.request().method() !== 'POST') { await route.fallback(); return; }
    requested = true; await gate; await route.fallback();
  });
  await page.goto(workspace+'/streamer/');
  await page.getByRole('button', { name: 'New goal', exact: true }).click();
  const form = page.getByRole('form', { name: 'Create streaming goal' });
  await form.getByLabel('Goal name', { exact: true }).fill('A better microphone');
  await form.getByRole('button', { name: 'Create goal', exact: true }).click();
  await expect.poll(() => requested).toBe(true);
  await expect(form.getByLabel('Goal name', { exact: true })).toBeDisabled();
  await expect(form.getByLabel('Target amount', { exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
  release();
  await expect(page.getByRole('article', { name: 'Goal A better microphone', exact: true })).toBeVisible();
  expect(heart.requests.find(item => item.path === '/api/streamer/goals')?.body.name).toBe('A better microphone');
});
