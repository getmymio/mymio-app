import {expect,test} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {newVideoDraft,exportFingerprint,restoreVideoDraft} from '../src/lib/studio-video';
import {applyRoomTone,restoreRoomTone,tonePatches} from '../src/lib/studio-room-tone';
import {rippleTranscriptCuts} from '../src/lib/studio-transcript-cuts';

const id='e'.repeat(32),jobId='3'.repeat(32);
const left={key:'left',title:'A',start:0,end:5},right={...left,key:'right',title:'B'};
const word={start:1,end:1.25,text:'um'};
const cue={...word,words:[word]};
const draft={...newVideoDraft(id),language:'en',windows:[{start:0,end:5}],cues:[cue],cuts:[left,right]};

test('room tone follows a single use across trimming, track changes and saved drafts',()=>{
  const edits=applyRoomTone(draft.cuts,{...word,cutKey:right.key},0);
  expect(edits[0]).toBe(left);
  const applied={...draft,cuts:edits};
  expect(exportFingerprint(applied)).not.toBe(exportFingerprint(draft));
  expect(tonePatches(restoreVideoDraft(id,applied))).toEqual([{cut:1,start:1,end:1.25}]);
  expect(tonePatches({...applied,exportTrack:1})).toEqual([]);
  const shorter=rippleTranscriptCuts(edits,[{cutKey:right.key,start:.3,end:.5}],()=> 'again');
  expect(tonePatches({cuts:shorter})).toEqual([{cut:2,start:1,end:1.25}]);
  expect(applyRoomTone(edits,word,0)).toBe(edits);
  expect(restoreRoomTone(edits,1,word,0)).toEqual(draft.cuts);
});

test('auditioning room tone is local and reversible, preserving both picture cuts on export',async({page})=>{
  await mockHeart(page);
  const base='/api/studio/video/sources',item=base+'/'+id;
  const source={id,name:'Tone.mp4',duration:5,width:320,height:180,has_audio:true,media_url:item+'/media'};
  let payload:unknown;
  await page.route(HEART+base,r=>r.fulfill({json:{sources:[source]}}));
  await page.route(HEART+item,r=>r.fulfill({json:source}));
  await page.route(HEART+source.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(5)}));
  let attempts=0;
  await page.route(HEART+item+'/room-tone**',r=>++attempts===1
    ?r.fulfill({status:422,json:{detail:'No quiet room tone near this word.'}})
    :r.fulfill({contentType:'audio/wav',body:silentWav(1)}));
  await page.route(HEART+item+'/export',r=>{
    payload=r.request().postDataJSON();return r.fulfill({json:{id:jobId,status:'queued'}});
  });
  await page.route(HEART+'/api/jobs/'+jobId,r=>r.fulfill({json:{id:jobId,status:'complete',progress:100,
    result:{duration:10,video_url:'/api/studio/video/exports/'+jobId+'/video',srt_url:null}}}));
  await page.addInitScript(({key,draft})=>localStorage.setItem(key,JSON.stringify(draft)),{key:'mymio:studio-video:v1:'+HEART+':'+id,draft});
  await page.goto((process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video');
  await page.getByLabel('Recent recordings',{exact:true}).selectOption(id);
  await page.getByRole('tab',{name:'Captions',exact:true}).click();
  await page.getByRole('button',{name:'Cut words in line 1'}).click();
  await page.getByRole('button',{name:'um',exact:true}).click();
  await page.getByLabel('Edit occurrence').selectOption('right');
  await page.getByText('Keep picture timing',{exact:true}).click();
  const preview=page.getByRole('button',{name:'Preview room tone',exact:true});
  await preview.click();
  await expect(page.getByText('No quiet room tone near this word.')).toBeVisible();
  await preview.click();
  await expect(page.getByLabel('Room-tone preview')).toBeVisible();
  await page.getByRole('button',{name:'Hear original',exact:true}).click();
  await expect(page.getByLabel('Original preview')).toBeVisible();
  await page.getByRole('button',{name:'Apply room tone'}).click();
  await page.getByText('Room-tone edits',{exact:false}).click();
  await page.getByText(/Cut 2 · 0:01/).click();
  await page.getByRole('button',{name:'Restore original sound'}).click();
  await expect(page.getByText('Room-tone edits',{exact:false})).toHaveCount(0);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  await page.getByRole('button',{name:'Export MP4',exact:true}).click();
  await expect(page.getByRole('link',{name:'Download MP4',exact:true})).toBeVisible();
  expect(payload).toMatchObject({ranges:[{start:0,end:5},{start:0,end:5}],room_tone:[{cut:1,start:1,end:1.25}]});
});
