import {expect,test,type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {exportFingerprint,newVideoDraft} from '../src/lib/studio-video';

const id='e'.repeat(32);
const entry=(process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/')+'?tool=video';
const exportPath='/api/studio/video/exports/'+'f'.repeat(32)+'/video';
const original='My saved narration is still here.';
const clip=process.env.MYMIO_STUDIO_BROWSER_FIXTURE?readFileSync(process.env.MYMIO_STUDIO_BROWSER_FIXTURE):silentWav(1);

async function openFinishedEdit(page:Page) {
  await mockHeart(page);
  const prefix='mymio:studio-video:v1:'+HEART+':';
  const draft=newVideoDraft(id);
  draft.cuts=[{start:0,end:1,key:'cut-1',title:'Round one'}];
  draft.output={video_url:exportPath,srt_url:null,duration:1,fingerprint:exportFingerprint(draft)};
  const source={id,name:'final.mp4',duration:1,width:96,height:64,has_audio:false,media_url:'/api/studio/video/sources/'+id+'/media'};
  await page.addInitScript(({prefix,id,draft,source,original})=>{
    localStorage.setItem(prefix+'library',JSON.stringify({items:[{id,name:source.name}],active:id}));
    localStorage.setItem(prefix+id,JSON.stringify(draft));
    localStorage.setItem('mymio-draft',JSON.stringify({script:original,project:'Friday show'}));
  },{prefix,id,draft,source,original});
  await page.route(HEART+'/api/studio/video/sources',route=>route.fulfill({json:{sources:[source]}}));
  await page.route(HEART+'/api/studio/video/sources/'+id,route=>route.fulfill({json:source}));
  await page.route(HEART+source.media_url,route=>route.fulfill({contentType:process.env.MYMIO_STUDIO_BROWSER_FIXTURE?'video/mp4':'audio/wav',body:clip}));
  await page.goto(entry);
  await page.getByRole('tab',{name:'Export',exact:true}).click();
  return page.getByRole('button',{name:'Narrate this edit'});
}

test('returning to an identical finished edit opens the original YouTube review without a second copy',async({page})=>{
  await openFinishedEdit(page);
  const item={id:'b'.repeat(32),title:'Earlier take',kind:'edit',status:'draft',revision:1,
    source_name:'final.mp4',description:'',duration:1,format:'landscape',mp4_url:exportPath};
  const actions:string[]=[];
  await page.route(HEART+'/api/studio/video/clip-week**',route=>{
    actions.push(route.request().method());
    return route.fulfill({json:{items:[{...item,id:'1'.repeat(32),title:'Other export'},item],
      aliases:[{id:item.id,variant:'video',edit_id:'f'.repeat(32)}]}});
  });
  await page.getByRole('button',{name:'Review for YouTube'}).click();
  await expect(page.getByLabel('Video title',{exact:true})).toHaveValue('Earlier take');
  expect(actions.every(action=>action==='GET')).toBe(true);
});

test('finished edit attaches once on demand, preserves the script and confirms replacing existing footage',async({page})=>{
  const narrate=await openFinishedEdit(page);
  let transfers=0;
  await page.route(HEART+exportPath,async route=>{transfers++;await route.fulfill({contentType:'video/mp4',body:clip});});
  await expect(narrate).toBeVisible();
  expect(transfers).toBe(0);
  await narrate.click();
  await expect(page.getByText('final-edit.mp4 is attached.')).toBeVisible();
  const script=page.getByRole('textbox',{name:'Script',exact:true});
  await expect(script).toHaveValue(original);
  expect(transfers).toBe(1);
  await page.getByRole('tab',{name:/Preview & export/}).click();
  const preview=page.getByLabel('Original video preview: final-edit.mp4',{exact:true});
  await expect(preview).toBeVisible();
  if(process.env.MYMIO_STUDIO_BROWSER_FIXTURE) await expect.poll(()=>preview.evaluate((v:HTMLVideoElement)=>v.readyState)).toBeGreaterThan(0);
  const editor=page.getByRole('button',{name:'Video editor',exact:true});
  await editor.click();
  await expect(page.getByRole('tab',{name:'Export',exact:true})).toHaveAttribute('aria-selected','true');
  await narrate.click();
  await expect(page.getByText('Replace the video attached to this voiceover?')).toBeVisible();
  expect(transfers).toBe(1);
  await page.getByRole('button',{name:'Keep current video'}).click();
  await expect(preview).toBeVisible();
  await editor.click();await narrate.click();
  await page.getByRole('button',{name:'Replace with finished edit'}).click();
  await expect(page.getByText('final-edit.mp4 is attached.')).toBeVisible();
  await expect(script).toHaveValue(original);
  expect(transfers).toBe(2);
});

test('missing files offer recovery and a cancelled transfer cannot replace the script or video',async({page})=>{
  const narrate=await openFinishedEdit(page);
  await page.route(HEART+exportPath,route=>route.fulfill({status:404,json:{detail:'gone'}}));
  await narrate.click();
  await expect(page.getByRole('alert').filter({hasText:'finished MP4 is no longer'})).toBeVisible();
  await expect(page.getByRole('link',{name:'Download MP4',exact:true})).toBeVisible();
  let allowResponse!:()=>void;
  const delay=new Promise<void>(resolve=>{allowResponse=resolve;});
  await page.route(HEART+exportPath,async route=>{await delay;await route.fulfill({contentType:'video/mp4',body:clip}).catch(()=>{});});
  const going=page.waitForRequest(HEART+exportPath);
  await page.getByRole('button',{name:'Retry attachment'}).click();await going;
  await page.getByRole('button',{name:'Cancel attachment'}).click();
  allowResponse();
  await expect(page.getByLabel('Attach the finished video edit')).toHaveCount(0);
  await expect(page.getByText('final-edit.mp4 is attached.')).toHaveCount(0);
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue(original);
});

test('one export makes both channel versions from the same cut and hands the vertical file to Voiceover',async({page})=>{
  await openFinishedEdit(page);
  const pairId='a'.repeat(32),base='/api/studio/video/exports/'+pairId;
  let renders=0;
  await page.route(HEART+'/api/studio/video/sources/'+id+'/export',route=>{
    renders++;
    expect(route.request().postDataJSON()).toEqual({ranges:[{start:0,end:1}],format:'channel_pair',framing:'fill',focus:'right',captions:[]});
    return route.fulfill({json:{id:pairId,status:'queued'}});
  });
  await page.route(HEART+'/api/jobs/'+pairId,route=>route.fulfill({json:{id:pairId,status:'complete',
    result:{video_url:base+'/video',vertical_url:base+'/vertical',srt_url:null,duration:1}}}));
  await page.route(HEART+base+'/vertical',route=>route.fulfill({contentType:'video/mp4',body:clip}));
  await page.getByRole('radio',{name:'Landscape and vertical',exact:true}).check();
  await expect(page.getByText('Previous export',{exact:true})).toBeVisible();
  await page.getByRole('radio',{name:'Fill frame',exact:true}).check();
  await page.getByRole('radio',{name:'Right side',exact:true}).check();
  const player=page.getByLabel('Original recording');
  await expect(player).toHaveCSS('object-position','100% 50%');
  await page.getByRole('button',{name:'Landscape clip',exact:true}).click();
  await expect(player).toHaveCSS('object-fit','contain');
  await expect(page.getByText(/16:9 preview/)).toBeVisible();
  await page.getByRole('button',{name:'Vertical Short',exact:true}).click();
  await expect(player).toHaveCSS('object-fit','cover');
  await page.getByRole('button',{name:'Export both videos'}).click();
  await expect(page.getByRole('link',{name:'Download landscape clip'})).toHaveAttribute('href',HEART+base+'/video');
  await expect(page.getByRole('link',{name:'Download vertical video'})).toHaveAttribute('href',HEART+base+'/vertical');
  await page.getByText('Earlier exports (1)').click();
  await expect(page.getByRole('link',{name:'MP4',exact:true})).toHaveAttribute('href',HEART+exportPath);
  expect(renders).toBe(1);
  await page.getByRole('button',{name:'Narrate vertical video'}).click();
  await expect(page.getByText('final-vertical.mp4 is attached.')).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Script',exact:true})).toHaveValue(original);
});
