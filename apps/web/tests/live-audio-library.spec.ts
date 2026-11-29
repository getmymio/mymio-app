import {expect,test} from '@playwright/test';
import {HEART} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

test('can protect a recording before saving optional Live performance and cleanup settings',async({page})=>{
  const heart=await mockLiveExtras(page,{interfaceMode:'advanced'});
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,PUT,OPTIONS'};
  const clip={id:'test-audio',alert_id:'d',sender:'Mira',created_at:'2026-11-15T12:00:00Z',kept:false,audio_url:'/api/audio/test.wav'};
  await page.route(`${HEART}/api/live/audio-library**`,async route=>{
    if(route.request().method()==='OPTIONS'){await route.fulfill({headers,status:204});return;}
    if(route.request().method()==='PUT'){clip.kept=route.request().postDataJSON().kept;await route.fulfill({headers,json:clip});return;}
    await route.fulfill({headers,json:{items:[clip],has_more:false}});
  });
  await page.goto(livePrefix+'/streamer/?tab=queue#alert-queue-settings');
  const dialog=page.getByRole('dialog',{name:'Queue settings'});
  const speechTiming=dialog.getByRole('group',{name:'Speech and caption timing',exact:true});
  const prepareNext=speechTiming.getByRole('checkbox',{name:'Prepare the next reviewed voice while an alert plays'});
  const captions=speechTiming.getByRole('combobox',{name:'Live caption timing',exact:true});
  await expect(prepareNext).not.toBeChecked();
  await expect(prepareNext).toHaveAccessibleDescription(/uses processing resources during playback and keeps the queue order/);
  await expect(captions).toHaveValue('precise');
  await expect(captions).toHaveAccessibleDescription(/saves a word-matching pass.*keeps the speech audio the same/);
  await expect(dialog.getByRole('button',{name:'Save queue settings',exact:true})).toBeDisabled();
  await dialog.getByText('Listen to or keep alert recordings').click();
  await dialog.getByRole('button',{name:'Keep recording',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'Kept · release recording'})).toHaveAttribute('aria-pressed','true');
  await dialog.getByLabel('Keep generated Live audio').selectOption('7');
  await prepareNext.check();
  await captions.selectOption('fast');
  await dialog.getByRole('button',{name:'Save queue settings',exact:true}).click();
  await expect.poll(()=>heart.settings.prepare_next).toBe(true);
  expect(heart.settings.caption_timing).toBe('fast');
  expect(heart.settings.review_mode).toBe('manual');
  expect(heart.settings.audio_retention_days).toBe(7);
});
