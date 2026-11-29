import {expect, test} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const streamer=(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/';

test('Streamer explains a broken saved voice and requires working files before marking it ready', async ({page}) => {
  await mockLiveExtras(page);
  const recovery = 'Live narrator (Everyday recording) is missing its audio file. Record or upload the take again. Open My Voices to update it.';
  await page.route(`${HEART}/api/live/voice-readiness`, route => route.fulfill({
    headers:{'Access-Control-Allow-Origin':'*'},
    json:{default_profile_id:'voice-live', profile_ids:['voice-live'], issues:[{code:'unavailable_recording', message:recovery}]}
  }));
  await page.goto(streamer);
  const status = page.locator('.sd-readiness:visible');
  await expect(status).toContainText('Live narrator');
  await expect(status).toContainText(recovery);
  await status.getByRole('button',{name:'Choose Streamer voice rules'}).click();
  await expect(page.getByRole('region',{name:'Voice and overlay rules'})).toContainText(recovery);
  await expect(page.getByLabel('Use visual alerts only for stream setup')).toHaveCount(0);
  await page.getByRole('button',{name:'Setup checklist',exact:true}).click();
  const guide=page.getByRole('complementary',{name:'Stream setup progress'});
  await expect(guide).toContainText(recovery);
  await guide.locator('summary').click();
  await expect(guide.locator('li').filter({hasText:'Repair alert voice'})).not.toContainText('checked');
});

test('a first-time streamer can complete visual, filter and OBS setup on a phone without reopening the checklist', async ({page}) => {
  await mockLiveExtras(page);
  await page.setViewportSize({width:360,height:800});
  await page.goto(streamer+'?tab=voices');
  const visual=page.getByLabel('Use visual alerts only for stream setup');
  await visual.check();
  await page.getByRole('link',{name:'Review message rules',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Message rules',exact:true})).toBeFocused();
  const confirmation=page.getByLabel('I have checked my saved message rules');
  await page.getByLabel('Banned words or phrases').fill('spoiler');
  await expect(confirmation).toBeDisabled();
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await confirmation.check();
  await page.getByRole('link',{name:'Add the browser source in OBS'}).click();
  await expect(page.getByRole('textbox',{name:'Browser source URL'})).toBeFocused();
  await page.getByLabel('I added this saved source in OBS').check();
  await page.getByRole('button',{name:'Setup checklist',exact:true}).click();
  const guide=page.getByRole('complementary',{name:'Stream setup progress'});
  await guide.locator('summary').click();
  await expect(guide.locator('li').filter({hasText:'Choose alert voice'})).toContainText('checked');
  await expect(guide.locator('li').filter({hasText:'Check message rules'})).toContainText('checked');
  await page.keyboard.press('Escape');
  await page.getByRole('tab',{name:'Voice Rules',exact:true}).click();
  await expect(visual).toBeChecked();await visual.uncheck();
  await page.reload();await expect(visual).not.toBeChecked();
});

test('editing alert timing opens the queue settings dialog directly from the overlay',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto(streamer+'?tab=voices');
  await page.getByRole('link',{name:'Create or edit overlay styles'}).click();
  await expect(page.getByRole('heading',{name:'Overlay designer',exact:true})).toBeFocused();
  await page.getByText('Text and alert animations',{exact:true}).click();
  await page.getByRole('link',{name:'Queue settings',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Queue settings',exact:true});
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-dialog-heading]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.goBack();
  await expect(page.getByRole('tab',{name:'Overlay & OBS'})).toHaveAttribute('aria-selected','true');
  expect(heart.requests).toEqual([]);
});
