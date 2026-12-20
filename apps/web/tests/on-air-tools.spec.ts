import {expect,test} from '@playwright/test';
import {resolve} from 'node:path';
import {HEART,mockHeart,silentWav} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const endpoint='/api/production/on-air';
const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Production-Tools',
  'Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS'};
type Kind='levels'|'countdown'|'lower-third'|'sponsor'|'viewers'|'now-playing';

async function fixtures(page:Parameters<typeof mockHeart>[0]){
  await mockHeart(page);
  const keys:Kind[]=['levels','countdown','lower-third','sponsor','viewers','now-playing'];
  const design={theme:'ink',accent:'#ef957f',align:'left',scale:100,title:'',subtitle:'',seconds:0,meter_style:'bars',sources:{},platforms:['twitch']};
  const widgets=Object.fromEntries(keys.map(kind=>[kind,{design:{...design},visible:false,output:endpoint+'/output/'+kind,size:[640,240]}])) as
    Record<Kind,{design:typeof design;visible:boolean;output:string;size:number[]}>;
  const music={tracks:[] as {id:string;title:string;seconds:number;extension:string;bytes:number}[],source:'Mymio music',connected:true,scene:'Program',
    active:null as string|null,phase:'stopped',last_track:null,error:null,auto_next:true};
  const data={widgets,music,countdown:{title:'Starting soon',finish_text:'Live',duration_seconds:180,ends_at_ms:null,paused_ms:null,revision:0}};
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith(endpoint),route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    const pieces=path.split('/');
    if(path.endsWith('/inputs'))return route.fulfill({headers:cors,json:{connected:true,inputs:['Mic USB','Game capture']}});
    if(path.endsWith('/level-preview'))return route.fulfill({headers:cors,json:{game:-13}});
    if(path.endsWith('/display')){
      widgets[pieces.at(-2) as Kind].visible=req.postDataJSON().visible;
    }else if(path.includes('/widgets/')&&req.method()==='PUT'){
      widgets[pieces.at(-1) as Kind].design=req.postDataJSON();
    }else if(path.endsWith('/music/tracks')&&req.method()==='POST'){
      music.tracks.push({id:'a'.repeat(32),title:'Local loop',seconds:4,extension:'.wav',bytes:1024});
      return route.fulfill({headers:cors,json:music});
    }else if(path.endsWith('/music/control')){
      expect(req.postDataJSON()).toEqual({action:'play',track:music.tracks[0].id});
      music.active=music.tracks[0].id;
      music.phase='playing';
      return route.fulfill({headers:cors,json:music});
    }
    return route.fulfill({headers:cors,json:data});
  });
  return data;
}

test('publishes a lower third after editing the saved design',async({page})=>{
  const data=await fixtures(page);
  await page.goto(prefix+'/streamer/#on-air-widgets');
  const panel=page.locator('#on-air-widgets');
  await panel.getByRole('button',{name:'Lower third',exact:true}).click();
  await panel.getByRole('button',{name:'Edit appearance'}).click();
  const editor=page.getByRole('dialog',{name:'Lower third'});
  await editor.getByLabel('Name',{exact:true}).fill('Alice Night');
  await editor.getByLabel('Role or subtitle').fill('Guest producer');
  await expect(editor.getByLabel('Private style preview')).toContainText('Alice Night');
  await editor.getByRole('button',{name:'Save appearance'}).click();
  await expect(editor).toBeHidden();
  expect(data.widgets['lower-third'].visible).toBe(false);
  await panel.getByRole('button',{name:'Show widget'}).click();
  await expect(panel.getByRole('button',{name:'Hide widget'})).toBeVisible();
  expect(data.widgets['lower-third'].design).toMatchObject({title:'Alice Night',subtitle:'Guest producer'});
  await panel.getByText('Browser Source',{exact:true}).click();
  await expect(panel.getByLabel('Browser Source URL')).toHaveValue(HEART+endpoint+'/output/lower-third');
});

test('maps the OBS game meter and sends an uploaded track only after explicit play',async({page})=>{
  const data=await fixtures(page);
  await page.goto(prefix+'/streamer/#live-audio-sources');
  const panel=page.locator('#live-audio-sources');
  await panel.getByRole('button',{name:'Choose audio inputs'}).click();
  const editor=page.getByRole('dialog',{name:'Choose audio inputs'});
  await editor.getByLabel('Game',{exact:true}).selectOption('Game capture');
  await editor.getByRole('button',{name:'Save meter'}).click();
  await expect(editor).toBeHidden();
  await panel.getByRole('button',{name:'Preview levels'}).click();
  await expect(panel.getByLabel('Live OBS levels')).toContainText('-13.0 dB');
  await panel.getByText('Music queue',{exact:true}).click();
  await panel.locator('input[type="file"]').setInputFiles({name:'Local loop.wav',mimeType:'audio/wav',buffer:silentWav(4)});
  await expect(panel.getByRole('button',{name:'Play Local loop in OBS'})).toBeVisible();
  expect(data.music.active).toBeNull();
  await panel.getByRole('button',{name:'Play Local loop in OBS'}).click();
  await expect(panel.getByText('Playing through OBS',{exact:true})).toBeVisible();
  expect(data.music.active).toBe('a'.repeat(32));
});

test('the OBS Browser Source stays transparent without real data',async({page})=>{
  const origin='https://mymio-obs.test';
  const entry=endpoint+'/output/levels';
  const assets=resolve(__dirname,'../../../core/mymio_heart/guest_assets');
  let signal:{label:string;db:number}|null=null;
  await page.route(url=>url.origin===origin,route=>{
    const path=new URL(route.request().url()).pathname;
    if(path===entry)return route.fulfill({path:resolve(assets,'on-air-widget.html')});
    if(path===endpoint+'/assets/on-air-widget.css')return route.fulfill({path:resolve(assets,'on-air-widget.css')});
    if(path===endpoint+'/assets/on-air-widget.js')return route.fulfill({path:resolve(assets,'on-air-widget.js')});
    if(path===entry+'/state')return route.fulfill({json:signal?{visible:true,levels:{mic:signal},
      design:{title:'Studio sound',subtitle:'',theme:'clear',align:'left',scale:100,accent:'#ef957f',meter_style:'bars'}}:{visible:false}});
    return route.fulfill({status:404});
  });
  await page.goto(origin+entry);
  const widget=page.locator('#widget');
  await expect(widget).toBeHidden();
  signal={label:'Microphone',db:-17.4};
  await expect(widget).toContainText('-17.4 dB');
  await expect(widget).toBeVisible();
  signal=null;
  await expect(widget).toBeHidden();
});
