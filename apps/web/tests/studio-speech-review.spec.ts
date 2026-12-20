import {expect,test,type Page} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {newVideoDraft,type VideoDraft} from '../src/lib/studio-video';

const url=(process.env.MYMIO_STUDIO_TEST_ENTRY??(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/')+'?tool=video',id='e'.repeat(32);
const base='/api/studio/video/sources',sourceUrl=base+'/'+id;
const tracks=[{index:0,title:'Game',language:''},{index:1,title:'Microphone',language:'pl'}];
async function recording(page:Page,draft:VideoDraft,trackCount:number){
  await mockHeart(page);
  const source={id,name:'Final.mp4',duration:1800,width:320,height:180,has_audio:true,audio_tracks:tracks.slice(0,trackCount),media_url:sourceUrl+'/media'};
  await page.route(HEART+base,r=>r.fulfill({json:{sources:[source]}}));
  await page.route(HEART+sourceUrl,r=>r.fulfill({json:source}));
  await page.route(HEART+source.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(4)}));
  await page.addInitScript(({key,draft})=>localStorage.setItem(key,JSON.stringify(draft)),{key:'mymio:studio-video:v1:'+HEART+':'+id,draft});
  await page.goto(url);
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
}

test('preview errors name the cause and loading can be stopped before audio arrives',async({page})=>{
  let release!:()=>void,attempts=0;const gate=new Promise<void>(resolve=>{release=resolve;});
  await recording(page,newVideoDraft(id),2);
  await page.route(HEART+sourceUrl+'/audio-preview**',async route=>{
    if(++attempts===1)return route.fulfill({status:409,json:{detail:'Another audio preview is loading. Try again in a moment.'}});
    await gate;await route.fulfill({contentType:'audio/wav',body:silentWav(1)}).catch(()=>{});
  });
  await page.getByRole('tab',{name:'Tools',exact:true}).click();
  await page.locator('.sve-tracks>summary').click();
  const listen=page.getByRole('button',{name:'Listen to captions and highlight analysis'});
  await listen.click();
  await expect(page.getByRole('status').filter({hasText:'Another audio preview is loading'})).toBeVisible();
  await listen.click();
  try{
    await expect.poll(()=>attempts).toBe(2);
    await page.getByRole('button',{name:'Stop preview of captions and highlight analysis'}).press('Enter');
    await expect(listen).toBeVisible();
  }finally{release();}
  await expect(page.locator('.sve-track-status')).toBeEmpty();
  await page.route(HEART+sourceUrl+'/audio-preview**',route=>route.fulfill({contentType:'audio/wav',body:silentWav(5)}));
  const video=page.getByLabel('Original recording');
  await video.evaluate((v:HTMLVideoElement)=>v.play());
  await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.paused)).toBe(false);
  await listen.click();
  await expect(page.locator('.sve-track-status')).toContainText('Playing Game');
  await expect.poll(()=>video.evaluate((v:HTMLVideoElement)=>v.paused)).toBe(true);
  await video.evaluate((v:HTMLVideoElement)=>v.play());
  await expect(page.locator('.sve-track-status')).toHaveText('Track preview stopped.');
});

test('review a partially cut caption, restore its timing, and keep just the searched lines',async({page})=>{
  const draft=newVideoDraft(id);
  draft.windows=[{start:0,end:600}];
  draft.cues=[{start:1,end:4,text:'Win.',editedFrom:'We win.',words:[{start:1,end:2,text:'We'},{start:2,end:4,text:' win.'}]},{start:6,end:8,text:'Next round.'}];
  draft.cuts=[{start:1,end:2,title:'Opening',key:'open'}];
  await recording(page,draft,1);
  await expect(page.locator('.sve-tracks')).toHaveCount(0);
  const panel=(name:string)=>page.getByRole('tab',{name,exact:true});
  await panel('Captions').click();
  await page.getByText('Analysis range and language',{exact:false}).first().click();
  await expect(page.getByLabel('Analyze from')).toHaveValue('10:00');
  await expect(page.getByLabel('Analyze until')).toHaveValue('20:00');
  await page.getByLabel('Analyze from').fill('abc');
  await page.getByText('Analysis range and language',{exact:false}).first().click();
  await expect(page.getByRole('button',{name:'Analyze speech'})).toBeDisabled();
  await expect(page.getByText(/Open the range settings below/)).toBeVisible();
  await panel('Export').click();
  await page.getByRole('button',{name:'Review affected captions'}).press('Enter');
  const transcript=page.locator('.sve-disclosure').filter({has:page.getByLabel('Search transcript')});
  await expect(transcript.locator('summary')).toBeFocused();
  await expect(transcript.getByRole('listitem')).toHaveCount(1);
  const edit=page.getByRole('button',{name:'Correct caption 1',exact:true});
  await edit.click();
  const dialog=page.getByRole('dialog',{name:'Correct caption 1'});
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Caption text').fill('Discard me');
  await dialog.getByLabel('Caption text').press('Escape');
  await expect(edit).toBeFocused();
  await edit.press('Enter');
  await expect(dialog.getByLabel('Caption text')).toHaveValue('Win.');
  await dialog.getByText('Original transcript',{exact:true}).click();
  await expect(dialog.getByText('We win.',{exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'Restore original text'}).click();
  await panel('Export').click();
  await expect(page.getByRole('button',{name:'Review affected captions'})).toHaveCount(0);
  await panel('Captions').click();
  await transcript.getByLabel('Search transcript').fill('round');
  await transcript.getByRole('button',{name:'Keep matching lines'}).click();
  await panel('Cut').click();
  const cuts=page.getByRole('list',{name:'Cuts in export order'}).getByRole('listitem');
  await expect(cuts).toHaveCount(2);await expect(cuts.nth(1)).toContainText('0:06 – 0:08');
});
