import {expect,test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const api=HEART+'/api/production';
const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Production-Tools',
  'Access-Control-Allow-Methods':'GET, POST, OPTIONS'};

test('OBS output starts only after confirming the current program scene',async({page})=>{
  await mockHeart(page);
  const state={scene:'Interview',recording:false,cpu:8,fps:30,render_lag:0,encode_lag:0,live_track:1,vod_track:2,recording_tracks:[1,3],
    broadcast:{main:{status:'offline'},destinations:[{name:'Twitch',status:'offline'}]},
    inputs:[{name:'Microphone',active:true,muted:false,monitor:'off',tracks:[1,3]}]};
  let starts=0;
  await page.route(api+'/readiness',route=>route.fulfill({headers:cors,json:state}));
  await page.route(api+'/readiness/output',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    starts++;
    expect(route.request().postDataJSON()).toEqual({program:'Interview',active:true});
    state.broadcast.main.status='sending';
    return route.fulfill({headers:cors,json:state});
  });
  await page.goto(prefix+'/streamer/?tab=dashboard');
  const panel=page.locator('#go-live-review');
  await panel.locator('summary').first().click();
  await expect(panel.getByText('Interview')).toBeVisible();
  await panel.getByText('Audio routes',{exact:true}).click();
  await expect(panel.getByRole('row',{name:/Microphone Included Excluded 1, 3/})).toBeVisible();
  await panel.getByRole('button',{name:'Review and go live'}).click();
  const confirm=page.getByRole('dialog',{name:'Go live with OBS'});
  await expect(confirm.getByText('Interview')).toBeVisible();
  expect(starts).toBe(0);
  await confirm.getByRole('button',{name:'Start OBS stream'}).click();
  await expect(panel.getByRole('button',{name:'Stop main OBS stream'})).toBeVisible();
  expect(starts).toBe(1);
});

test('a described overlay has a private preview and becomes an editable draft on demand',async({page})=>{
  await mockHeart(page);
  await page.goto(prefix+'/streamer/?tab=overlay');
  await page.getByRole('button',{name:'Describe an overlay'}).click();
  const modal=page.getByRole('dialog',{name:'Describe an overlay'});
  await modal.getByLabel('What should it look like?').fill('Make a portrait alert with #a4e4dc, “Thank you!”, no animation.');
  await modal.getByRole('button',{name:'Preview design'}).click();
  await expect(modal.getByText(/Private preview · Portrait · Centered · Static/)).toBeVisible();
  await expect(modal.getByText('Thank you!',{exact:true})).toBeVisible();
  await modal.getByRole('button',{name:'Use in my draft'}).click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByText('Prompt design applied to your draft',{exact:true})).toBeVisible();
});

test('snapshot compare and restore are separate actions',async({page})=>{
  await mockHeart(page);
  const saved={id:'abc',name:'Prepared',time:new Date().toISOString(),scene:'Interview',scope:['Main','Profile']};
  let restored=0;
  await page.route(HEART+'/api/cue-cards',route=>route.fulfill({json:{revision:0,plans:[],run:null,questions:[],
    obs:{connected:true,scenes:['Interview']},moderator_pins:false,server_time:new Date().toISOString()}}));
  await page.route(api+'/snapshots',route=>route.fulfill({json:[saved]}));
  await page.route(api+'/snapshots/abc/compare',route=>route.fulfill({json:{compare_token:'a'.repeat(64),can_restore:true,
    changes:[{kind:'items',name:'Camera',state:'change',before:{enabled:false},after:{enabled:true}}]}}));
  await page.route(api+'/snapshots/abc/restore',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    restored++;
    expect(route.request().postDataJSON()).toEqual({compare_token:'a'.repeat(64)});
    return route.fulfill({headers:cors,json:{results:[{name:'Camera',state:'restored'}]}});
  });
  await page.goto(prefix+'/cue-cards/#show-snapshots');
  const panel=page.locator('#show-snapshots');
  await panel.getByLabel('Saved snapshot').selectOption('abc');
  await panel.getByRole('button',{name:'Compare with OBS'}).click();
  await expect(panel.getByText(/Hidden → Visible/)).toBeVisible();
  expect(restored).toBe(0);
  await panel.getByRole('button',{name:'Restore listed settings'}).click();
  await expect(panel.getByRole('status')).toHaveText('1 settings restored.');
  expect(restored).toBe(1);
});
