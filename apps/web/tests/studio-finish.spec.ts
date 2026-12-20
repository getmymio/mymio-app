import {test,expect} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const id='c'.repeat(32),finished='d'.repeat(32),jobId='f'.repeat(32);
const base='/api/studio/video';
const source={id,name:'Presentation.mp4',duration:4,width:1280,height:720,has_audio:true,
  media_url:base+'/sources/'+id+'/media'};

test('a finished copy has an independent edit, A/B playback, approachable controls and a guarded dialogue change',async({page})=>{
  await mockHeart(page);
  await page.setViewportSize({width:1280,height:720});
  const key='mymio:studio-video:v1:'+HEART+':library';
  await page.addInitScript(({id,key})=>localStorage.setItem(key,JSON.stringify({items:[{id,name:'Presentation.mp4'}],active:id})),{id,key});
  const copy={...source,id:finished,name:'Presentation - Finished.mp4',media_url:base+'/sources/'+finished+'/media'};
  let requestId='',options: Record<string,unknown>={};
  await page.route(HEART+base+'/**',async route=>{
    const url=new URL(route.request().url()).pathname;
    if(url===base+'/sources')return route.fulfill({json:{sources:requestId?[source,copy]:[source]}});
    if(url===base+'/finish-options')return route.fulfill({json:{stabilization:true,lipsync:true,restore:false,face_scan:true}});
    if(url===base+'/sources/'+id+'/eye-line')return route.fulfill({json:{x:.4,y:.43,turns:[1.2]}});
    if(url===base+'/sources/'+id)return route.fulfill({json:source});
    if(url===base+'/sources/'+finished)return route.fulfill({json:{...copy,finish:{source_id:id,controls:options,warnings:[]}}});
    if(url.endsWith('/media'))return route.fulfill({contentType:'audio/wav',body:silentWav(4)});
    if(url.endsWith('/finish')){
      requestId=route.request().headers()['x-mymio-request-id'];
      options=route.request().postDataJSON();
      return route.fulfill({status:202,json:{id:jobId,status:'queued'}});
    }
    if(url===base+'/requests/'+requestId)return route.fulfill({json:{source_id:id,job_id:jobId,kind:'studio_video_finish',state:'accepted'}});
    return route.fallback();
  });
  await page.route(HEART+'/api/jobs/'+jobId,route=>route.fulfill({json:{id:jobId,status:'complete',result:{source:{...copy,
    finish:{source_id:id,controls:options,warnings:[],before:{lufs:-27,true_peak:-15},after:{lufs:-16,true_peak:-4},gain_db:11}}}}}));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await page.getByRole('button',{name:'Improve recording'}).click();
  const panel=page.getByRole('dialog');
  const button=(name:string)=>panel.getByRole('button',{name,exact:true});
  const render=button('Render new copy');
  await expect(render).toBeDisabled();
  await button('Dialogue').click();
  await panel.locator('input[type=file]').setInputFiles({name:'line.wav',mimeType:'audio/wav',buffer:silentWav(4)});
  await panel.getByLabel('Corrected caption').fill('Updated version');
  await expect(render).toBeDisabled();
  await panel.getByLabel('Match mouth movement').check();
  await panel.getByLabel('I reviewed and approve this change.').check();
  await expect(render).toBeEnabled();
  await page.reload();
  await page.getByRole('button',{name:'Improve recording'}).click();
  await expect(panel.getByLabel('Corrected caption')).toHaveValue('Updated version');
  await expect(panel.getByLabel('Match mouth movement')).toBeChecked();
  await expect(panel.getByLabel('I reviewed and approve this change.')).not.toBeChecked();
  await expect(render).toBeDisabled();
  await button('Remove new take').click();
  await button('Picture').click();
  await panel.getByLabel('Frame the speaker').check();
  await button('Find eye line').click();
  await button('0:01.2').click();
  await expect(panel.getByRole('slider',{name:'Eye height'})).toHaveValue('43');
  await panel.getByLabel('Camera stabilization').selectOption('gentle');
  await expect(panel.getByText('Edge zoom')).toBeVisible();
  await button('Sound').click();
  await panel.getByLabel('Match loudness').check();
  await button('Cleanup').click();
  const canvas=panel.locator('.sf-draw');
  const bounds=(await canvas.boundingBox())!;
  expect(bounds.width).toBeGreaterThan(220);
  await page.mouse.move(bounds.x+20,bounds.y+18);
  await page.mouse.down();
  await page.mouse.move(bounds.x+190,bounds.y+99);
  await page.mouse.up();
  await expect(panel.getByText('Remove area 1')).toBeVisible();
  await render.click();
  await expect(button('Open finished copy')).toBeVisible();
  expect(requestId).toMatch(/^[0-9a-f]{32}$/);
  expect(options).toMatchObject({level:true,steady:'gentle',regions:[{kind:'cover'}],pickup:null,
    eye_line:{x:.4,y:.43,zoom:16}});
  await button('A · Original').click();
  await expect(panel.locator('video')).toHaveAttribute('src',HEART+source.media_url);
  await button('B · Finished').click();
  await expect(panel.locator('video')).toHaveAttribute('src',HEART+copy.media_url);
  await page.keyboard.press('Escape');
  await page.reload();
  await page.getByRole('button',{name:'Improve recording'}).click();
  await button('Compare last copy').click();
  await button('Open finished copy').click();
  await expect(page.getByLabel('Recent recordings',{exact:true})).toHaveValue(finished);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // If localStorage fills up, a deliberately emptied working copy and its
  // history must still win over the older copy when opened from Compare.
  await expect(page.getByRole('button',{name:'Saved versions'})).toContainText('· Saved');
  await page.evaluate(id=>{
    const put=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value){
      if(key.startsWith('mymio:studio-video:v1:')&&key.endsWith(id))
        throw new DOMException('Full','QuotaExceededError');
      put.call(this,key,value);
    };
  },finished);
  await page.getByRole('button',{name:'Remove cut 1',exact:true}).click();
  await expect(page.getByRole('button',{name:'Saved versions'})).toContainText('Saved locally');
  await page.getByRole('tab',{name:'Tools',exact:true}).click();
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  await page.getByRole('button',{name:'Improve recording'}).click();
  await button('Compare last copy').click();
  await button('Open finished copy').click();
  await expect(page.getByLabel('Recent recordings',{exact:true})).toHaveValue(finished);
  await expect(page.getByRole('tab',{name:'Tools',exact:true})).toHaveAttribute('aria-selected','true');
  await expect(page.getByRole('button',{name:'Remove cut 1',exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await expect(page.getByRole('button',{name:'Remove cut 1',exact:true})).toBeEnabled();
});

test('a recovered pickup stays on the right phrase and preserves previous edits',async({page})=>{
  await mockHeart(page);
  const key='mymio:studio-video:v1:'+HEART+':';
  const token='a'.repeat(32);
  await page.addInitScript(({id,key,token,heart})=>{
    localStorage.setItem(key+'library',JSON.stringify({items:[{id,name:'Presentation.mp4'}],active:id}));
    localStorage.setItem('yap:finish:'+heart+':'+id,token);
    localStorage.setItem(key+id,JSON.stringify({sourceId:id,captionVersion:1,format:'vertical',cuts:[
      {start:0,end:3,key:'opening',title:'Welcome'},{start:3,end:4,key:'end',title:'Outro'}],
      chapters:{titles:{'mark:opening:1.25':'Demo'},hidden:[],marks:[{cut:'opening',title:'Chapter',sourceTime:1.25}]},
      cues:[{start:1,end:3,text:'The old name',words:[
        {start:1,end:1.5,text:'The'},{start:1.5,end:2,text:' old'},{start:2,end:3,text:' name'}]}]}));
  },{id,key,token,heart:HEART});
  const copy={...source,id:finished,name:'Edited.mp4',duration:2,media_url:base+'/sources/'+finished+'/media',
    finish:{source_id:id,warnings:[],controls:{start:1,end:3,regions:[],audio_track:0,
      pickup:{start:1.5,end:2,words:'new',approved:true}}}};
  await page.route(HEART+base+'/sources',route=>route.fulfill({json:{sources:[source,copy]}}));
  await page.route(HEART+base+'/sources/'+id,route=>route.fulfill({json:source}));
  await page.route(HEART+base+'/sources/*/media',route=>route.fulfill({contentType:'audio/wav',body:silentWav(4)}));
  await page.route(HEART+base+'/requests/'+token,route=>route.fulfill({json:{source_id:id,kind:'studio_video_finish',state:'accepted',job_id:jobId}}));
  await page.route(HEART+'/api/jobs/'+jobId,route=>route.fulfill({json:{id:jobId,status:'complete',result:{source:copy}}}));
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await expect(page.getByRole('button',{name:'Review finished copy'})).toBeVisible();
  const edit=await page.evaluate(key=>JSON.parse(localStorage.getItem(key)!),key+finished);
  expect(edit.format).toBe('vertical');
  expect(edit.cuts).toEqual([{start:0,end:2,key:'opening',title:'Welcome'}]);
  expect(edit.cues.map((item:{text:string})=>item.text)).toEqual(['The','new','name']);
  expect(edit.chapters.titles).toEqual({'mark:opening:0.25':'Demo'});
});
