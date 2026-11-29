import { expect, test } from '@playwright/test';
import { appearance, HEART, liveSettings, mockHeart } from './heart-fixture';

const livePrefix = process.env.MYMIO_LIVE_TEST_PREFIX ?? '';
const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS' };
const preset = { id: 'saved-style', name: 'Saved supporter style', appearance: { ...appearance, accent: '#12aabc' } };
const savedSettings = { ...liveSettings, patterns: ['spoiler'], banned_words: ['existing'], appearances: [preset], default_appearance_id: preset.id };

test('retries failed settings and rebases offline edits without replacing saved filters or presets', async ({ page }) => {
  const heart = await mockHeart(page);
  let unavailable = true;
  await page.route(`${HEART}/api/live/settings`, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    await route.fulfill({ status: unavailable ? 503 : 200, headers, contentType: 'application/json', body: JSON.stringify(unavailable ? { detail: 'Settings are temporarily unavailable.' } : savedSettings) });
  });
  await page.goto(livePrefix+'/streamer/?tab=moderation');
  await expect(page.getByRole('alert').filter({ hasText: 'Settings are temporarily unavailable.' })).toBeVisible();
  await page.getByLabel('Banned words or phrases', { exact: true }).fill('newword');
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
  unavailable = false;
  await page.getByRole('button', { name: 'Retry loading settings', exact: true }).click();
  await expect(page.getByLabel('Banned words or phrases', { exact: true })).toHaveValue('existing\nnewword');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toHaveCount(0);
  expect(heart.requests.find(item => item.path === '/api/live/settings')?.body).toMatchObject({ banned_words: ['existing', 'newword'], patterns: ['spoiler'], appearances: [preset], default_appearance_id: preset.id });
});

test('keeps edits made during the initial settings response alongside unseen saved entries', async ({ page }) => {
  const heart = await mockHeart(page);
  let release!: () => void;
  const responseGate = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  await page.route(`${HEART}/api/live/settings`, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    requested = true; await responseGate;
    await route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(savedSettings) });
  });
  await page.goto(livePrefix+'/streamer/?tab=moderation');
  await expect.poll(() => requested).toBe(true);
  await page.getByLabel('Banned words or phrases', { exact: true }).fill('draftword');
  release();
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect.poll(() => heart.requests.find(item => item.path === '/api/live/settings')?.body.banned_words).toEqual(['existing', 'draftword']);
  expect(heart.requests.find(item => item.path === '/api/live/settings')?.body.appearances).toEqual([preset]);
});

test('times out a stalled settings request and recovers without losing the draft', async ({ page }) => {
  await mockHeart(page);
  let stalled = true, requested = false, release!: () => void;
  const oldResponse = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${HEART}/api/live/settings`, async route => {
    if (route.request().method() !== 'GET') { await route.fallback(); return; }
    if (stalled) { requested = true; await oldResponse; }
    await route.fulfill({ headers, contentType: 'application/json', body: JSON.stringify(savedSettings) }).catch(() => {});
  });
  try {
    await page.goto(livePrefix+'/streamer/?tab=moderation');
    await expect.poll(() => requested).toBe(true);
    await page.getByLabel('Banned words or phrases', { exact: true }).fill('keep-after-timeout');
    await expect(page.getByRole('alert').filter({ hasText: 'Loading Streamer settings timed out.' })).toBeVisible({ timeout: 12_000 });
    await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeDisabled();
    stalled = false;
    await page.getByRole('button', { name: 'Retry loading settings', exact: true }).click();
    await expect(page.getByLabel('Banned words or phrases', { exact: true })).toHaveValue('existing\nkeep-after-timeout');
    await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeEnabled();
    release();
    await expect(page.getByRole('alert').filter({ hasText: 'Loading Streamer settings timed out.' })).toHaveCount(0);
  } finally { release(); }
});

test('restores an unsaved draft after sidebar navigation and reload, then explicitly discards it', async ({ page }) => {
  await mockHeart(page);
  page.on('dialog', dialog => dialog.accept());
  await page.goto(livePrefix+'/streamer/?tab=moderation');
  await expect(page.getByRole('button',{name:'Save changes',exact:true})).toHaveCount(0);
  await page.getByLabel('Banned words or phrases', { exact: true }).fill('keep-this-draft');
  await page.getByRole('link', { name: 'My voices', exact: true }).click();
  await expect(page).toHaveURL(url=>url.pathname===livePrefix+'/voices/'&&!url.search);
  await expect(page.getByRole('heading', { name: 'My voices.', exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Streamer', exact: true }).click();
  await expect(page).toHaveURL(url=>url.pathname===livePrefix+'/streamer/'&&!url.search);
  await expect(page.getByRole('status').filter({ hasText: 'Your unsaved Streamer draft was restored' })).toBeVisible();
  await page.getByRole('tab', { name: 'Moderation', exact: true }).click();
  await expect(page).toHaveURL(url=>url.pathname===livePrefix+'/streamer/'&&url.search==='?tab=moderation');
  await expect(page.getByLabel('Banned words or phrases', { exact: true })).toHaveValue('keep-this-draft');
  await page.reload();
  await expect(page.getByLabel('Banned words or phrases', { exact: true })).toHaveValue('keep-this-draft');
  await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await page.getByRole('dialog',{name:'Discard Streamer draft?'}).getByRole('button',{name:'Discard unsaved changes'}).click();
  await expect(page.getByLabel('Banned words or phrases', { exact: true })).toHaveValue('');
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('mymio:personal:streamer-draft:')))).toEqual([]);
});

test('describes a partial save accurately and keeps only the unfinished overlay design dirty', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.route(`${HEART}/api/live/appearance`, async route => {
    if (route.request().method() !== 'PUT') { await route.fallback(); return; }
    await route.fulfill({ status: 503, headers, contentType: 'application/json', body: JSON.stringify({ detail: 'Design storage is temporarily unavailable.' }) });
  });
  await page.goto(livePrefix+'/streamer/?tab=moderation');
  await expect(page.getByRole('button',{name:'Save changes',exact:true})).toHaveCount(0);
  await page.getByLabel('Banned words or phrases', { exact: true }).fill('saved-rule');
  await page.getByRole('tab', { name: 'Overlay & OBS', exact: true }).click();
  await page.getByText('Size and position', {exact:true}).click();
  await page.getByLabel('Width (px)', { exact: true }).fill('500');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Voice and moderation rules were saved, but the overlay design could not be saved.' })).toBeVisible();
  expect(heart.requests.find(item => item.path === '/api/live/settings')?.body.banned_words).toEqual(['saved-rule']);
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Discard draft', exact: true }).click();
  await page.getByRole('dialog',{name:'Discard Streamer draft?'}).getByRole('button',{name:'Discard unsaved changes'}).click();
  await expect(page.getByLabel('Width (px)', { exact: true })).toHaveValue('720');
  await page.getByRole('tab', { name: 'Moderation', exact: true }).click();
  await expect(page.getByLabel('Banned words or phrases', { exact: true })).toHaveValue('saved-rule');
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toHaveCount(0);
});

test('validates a missing rule voice before either settings or appearance is written', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.route(`${HEART}/api/live/settings`,async route=>{
    if(route.request().method()!=='GET'){await route.fallback();return;}
    await route.fulfill({headers,contentType:'application/json',body:JSON.stringify({...liveSettings,rules:[{min_amount:10,command:null,tier:null,profile_id:'deleted-voice'}]})});
  });
  await page.goto(livePrefix+'/streamer/?tab=voices');
  await expect(page.getByLabel('Voice',{exact:true})).toHaveValue('deleted-voice');
  await page.getByLabel('Minimum amount',{exact:true}).fill('20');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Choose an available voice for rule 1' })).toBeVisible();
  expect(heart.requests.filter(item => item.path.startsWith('/api/live/'))).toEqual([]);
});

test('keeps editing and saving usable when browser draft storage is full', async ({ page }) => {
  await mockHeart(page);
  await page.addInitScript(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) { if (key.startsWith('mymio:personal:streamer-draft:')) throw new DOMException('Full', 'QuotaExceededError'); return save.call(this, key, value); };
  });
  await page.goto(livePrefix+'/streamer/?tab=moderation');
  await expect(page.getByRole('button',{name:'Save changes',exact:true})).toHaveCount(0);
  await page.getByLabel('Banned words or phrases', { exact: true }).fill('save-despite-quota');
  await expect(page.getByRole('status').filter({ hasText: 'This draft could not fit in browser storage' })).toBeVisible();
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save changes', exact: true })).toHaveCount(0);
});
