import {test,expect,type Locator} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import type {Profile} from '../src/lib/api';

async function expandReuse(region:Locator){
  if(await region.locator('details').getAttribute('open')===null)await region.locator('summary').click();
}

test('Studio keeps cue-reuse preferences as a draft and shows exact reuse receipts',async({page})=>{
  const heart=await mockHeart(page);const requests:Array<Record<string,unknown>>=[];
  const profile:Profile={
    id:'studio-traits',name:'Polish voice',reference_id:'ref-test',checkpoint_id:'omnivoice',speed:1,
    speech_traits:{version:1,rules:[{kind:'rhotacism',language:'pl',strength:100}]},
  };
  heart.profiles.push(profile);
  await page.route(`${HEART}/api/timeline`,async route=>{
    const body=route.request().postDataJSON();requests.push(body);
    await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{id:'timeline-test',audio_url:'/api/audio/timeline-test.wav',duration:2,sample_rate:24000,
      blocks:body.blocks.map((block:{id:string;text:string},index:number)=>({...block,start:index,end:index+1,cache_hit:index===0,words:[]})),
      srt_url:'/api/audio/timeline-test.srt',vtt_url:'/api/audio/timeline-test.vtt',cue_cache:{enabled:body.reuse_cues,hits:1,misses:1,total:2,forced:body.force_regenerate}}});
  });
  await page.goto('/studio/?voice=studio-traits');await page.getByRole('textbox',{name:'Script',exact:true}).fill('Rower czeka przy rzece. Dziękuję za oglądanie.');
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const settings=page.getByRole('dialog',{name:'Project settings',exact:true});
  const reuse=page.getByRole('region',{name:'Timeline cue reuse',exact:true});
  await expandReuse(reuse);const choice=reuse.getByRole('checkbox',{name:'Reuse unchanged timeline cues',exact:true});
  await expect(choice).toBeChecked();expect(requests).toHaveLength(0);
  await settings.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Compile timeline',exact:true}).click();
  await expect(page.getByRole('status',{name:'Timeline audio reuse',exact:true})).toContainText('Latest compile: 1 reused; 1 generated.');
  expect(requests[0]).toMatchObject({profile_id:'studio-traits',text:'Rower czeka przy rzece. Dziękuję za oglądanie.',reuse_cues:true,force_regenerate:false});
  expect(requests[0]).not.toHaveProperty('speech_traits');
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await expandReuse(reuse);await choice.uncheck();
  await settings.getByRole('button',{name:'Done',exact:true}).click();await page.reload();
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  await expandReuse(reuse);await expect(choice).not.toBeChecked();
  await reuse.getByRole('button',{name:'Regenerate every cue',exact:true}).click();
  await expect.poll(()=>requests.length).toBe(2);expect(requests[1]).toMatchObject({reuse_cues:false,force_regenerate:true});
});

test('clearing cue reuse is an explicit action and does not regenerate or replace the project',async({page})=>{
  await mockHeart(page);let cleared=0;
  await page.route(`${HEART}/api/studio/cue-cache`,route=>{if(route.request().method()==='DELETE')cleared++;return route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{removed_entries:4,entries:0,bytes:0}});});
  await page.setViewportSize({width:320,height:900});await page.goto('/studio/');
  const script=page.getByRole('textbox',{name:'Script',exact:true});await script.fill('Keep my script after clearing reusable cues.');
  await page.getByRole('button',{name:'Project settings',exact:true}).click();
  const reuse=page.getByRole('region',{name:'Timeline cue reuse',exact:true});await reuse.locator('summary').click();expect(cleared).toBe(0);
  await reuse.getByRole('button',{name:'Clear stored cue audio',exact:true}).click();
  await expect.poll(()=>cleared).toBe(1);
  await page.getByRole('dialog',{name:'Project settings',exact:true}).getByRole('button',{name:'Done',exact:true}).click();
  await expect(script).toHaveValue('Keep my script after clearing reusable cues.');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
