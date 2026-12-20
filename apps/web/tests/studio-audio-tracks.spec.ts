import {expect,test} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {exportFingerprint,newVideoDraft,restoreVideoDraft,switchAnalysisTrack} from '../src/lib/studio-video';

test('legacy export signatures survive reload while isolated track edits retain their own captions',()=>{
  const id='d'.repeat(32);
  const draft={...newVideoDraft(id),cuts:[{start:0,end:1,key:'opening',title:'Opening'}],captions:false,
    cues:[{start:.2,end:.7,text:'Corrected mix line',editedFrom:'Mixed line'}],windows:[{start:0,end:1}]};
  const legacy='[[[0,1]],"source",[]]';
  expect(exportFingerprint(restoreVideoDraft(id,draft))).toBe(legacy);
  const separate={...switchAnalysisTrack(draft,1),exportTrack:1,cues:[{start:0,end:.4,text:'Microphone line'}]};
  const restored=restoreVideoDraft(id,JSON.parse(JSON.stringify(separate)));
  expect(restored.cues).toEqual(separate.cues);
  expect(exportFingerprint(restored)).not.toBe(legacy);
  expect(switchAnalysisTrack(restored,0).cues).toEqual(draft.cues);
  expect(exportFingerprint({...restored,exportTrack:0})).toBe(legacy);
});

test('an OBS editor can audition, caption and export different tracks and reopen the choices',async({page})=>{
  await mockHeart(page);
  const sourceId='a'.repeat(32),jobId='b'.repeat(32),exportId='c'.repeat(32);
  const library='/api/studio/video/sources',base=library+'/'+sourceId;
  const source={id:sourceId,name:'Team replay.mkv',duration:4,width:160,height:90,has_audio:true,media_url:base+'/media',
    audio_tracks:[{index:0,title:'Stream mix',language:''},{index:1,title:'Microphone',language:'pol'}]};
  let imported=false,analyzed=-1,exportTrack=-1,preview=-1;
  await page.route(HEART+library+'**',async route=>{
    const url=new URL(route.request().url()),post=route.request().method()==='POST';
    if(url.pathname===library){if(post)imported=true;return route.fulfill({json:post?source:{sources:imported?[source]:[]}});}
    if(url.pathname===base)return route.fulfill({json:source});
    if(url.pathname===base+'/media')return route.fulfill({contentType:'audio/wav',body:silentWav(4)});
    if(url.pathname.endsWith('/audio-preview')){
      preview=Number(url.searchParams.get('track'));
      return route.fulfill({contentType:'audio/wav',body:silentWav(.5)});
    }
    if(url.pathname.endsWith('/analyze')){
      analyzed=route.request().postDataJSON().audio_track??0;
      return route.fulfill({json:{id:jobId,status:'queued'}});
    }
    if(url.pathname.endsWith('/export')){
      exportTrack=route.request().postDataJSON().audio_track??0;
      return route.fulfill({json:{id:exportId,status:'queued'}});
    }
    return route.abort();
  });
  await page.route(HEART+'/api/jobs/*',route=>{
    const id=route.request().url().endsWith(jobId)?jobId:exportId;
    return route.fulfill({json:{id,status:'complete',result:id===jobId?
      {start:0,end:4,language:'pl',cues:[{start:1,end:2,text:'Ostatnia runda.'}],suggestions:[]}:
      {video_url:'/api/studio/video/exports/'+exportId+'/video',srt_url:null,duration:4}}});
  });
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??(process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/studio/')+'?tool=video');
  await page.getByLabel('Import recording',{exact:true}).setInputFiles({name:source.name,mimeType:'video/x-matroska',buffer:silentWav(4)});
  const panel=(name:string)=>page.getByRole('tab',{name,exact:true});
  await panel('Tools').click();
  const tracks=page.locator('summary').filter({hasText:'Audio tracks'});
  await tracks.click();
  const analysis=page.getByRole('combobox',{name:'Captions and highlight analysis'});
  const output=page.getByRole('combobox',{name:'Audio in exported video'});
  await analysis.selectOption('1');
  await page.getByRole('button',{name:'Listen to captions and highlight analysis'}).click();
  await expect.poll(()=>preview).toBe(1);
  await panel('Captions').click();
  await page.getByRole('button',{name:'Analyze speech'}).click();
  await expect.poll(()=>analyzed).toBe(1);
  await expect(page.getByRole('button',{name:'Analyze speech'})).toBeEnabled();
  await expect(page.getByText('Ostatnia runda.',{exact:true}).first()).toBeVisible();
  await panel('Tools').click();
  await analysis.selectOption('0');
  await panel('Captions').click();
  await expect(page.getByText('Ostatnia runda.',{exact:true})).toHaveCount(0);
  await panel('Tools').click();
  await analysis.selectOption('1');
  await panel('Captions').click();
  await expect(page.getByText('Ostatnia runda.',{exact:true}).first()).toBeVisible();
  await panel('Cut').click();
  await page.getByRole('button',{name:'Add to edit',exact:true}).click();
  await panel('Export').click();
  await page.getByRole('button',{name:'Export MP4',exact:true}).click();
  await expect.poll(()=>exportTrack).toBe(0);
  await expect(page.getByRole('link',{name:'Download MP4',exact:true})).toBeVisible();
  await panel('Tools').click();
  await output.selectOption('1');
  await panel('Export').click();
  await expect(page.getByRole('button',{name:'Export MP4',exact:true})).toBeEnabled();
  await page.reload();
  await panel('Tools').click();
  await tracks.click();
  await expect(analysis).toHaveValue('1');
  await expect(output).toHaveValue('1');
});
