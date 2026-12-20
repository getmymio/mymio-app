import {expect,test} from '@playwright/test';
import {comparePosition,type EpisodeExport} from '../src/lib/studio-episode-delivery';
import {HEART,mockHeart} from './heart-fixture';

const entry=process.env.MYMIO_STUDIO_TEST_ENTRY??'/studio/';
const original:EpisodeExport={id:'first',source_id:'source',name:'First edit',format:'landscape',time:null,
  duration:16,ranges:[{start:10,end:26,offset:0}],video_url:'/api/studio/video/exports/first/video',vertical_url:null,has_captions:true};
const revised:EpisodeExport={...original,id:'revised',name:'Revised edit',duration:12,
  ranges:[{start:10,end:16,offset:0},{start:20,end:26,offset:6}],video_url:'/api/studio/video/exports/revised/video'};

test('switching drafts maps the playhead through transcript cuts',()=>{
  expect(comparePosition(original,revised,11)).toEqual({time:7,kind:'matched'});
  expect(comparePosition(original,revised,9)).toEqual({time:6,kind:'nearest'});
  expect(comparePosition(revised,{...original,source_id:'other'},9)).toEqual({time:9,kind:'clock'});
});

test('operators can package a draft, review it and switch between finished drafts',async({page})=>{
  await mockHeart(page);
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Production-Tools',
    'Access-Control-Allow-Methods':'GET, POST, DELETE, OPTIONS'};
  const review={id:'test-review',fragment:'local-scoped-test-fragment',title:'Revised edit',export_id:'revised',
    variant:'video',active:true,expires:4102444800,comments:[]};
  let packaged=false,shared=false;
  await page.route(HEART+'/api/studio/episodes**',async route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(path.endsWith('/packs')){
      expect(request.headers()['x-mymio-production-tools']).toBe('1');
      expect(request.postDataJSON()).toMatchObject({export_id:'revised',title:'Episode two',format:'publish',clips:2});
      packaged=true;
      return route.fulfill({json:{id:'pack'},headers});
    }
    if(path.endsWith('/reviews')){
      if(request.method()==='POST'){
        expect(request.postDataJSON()).toMatchObject({export_id:'revised',hours:48});
        shared=true;
        return route.fulfill({json:review,headers});
      }
      return route.fulfill({json:{local_address:HEART,public_address:null,tunnel:null,message:null,
        reviews:shared?[{...review,fragment:undefined}]:[]},headers});
    }
    return route.fulfill({json:{exports:[revised,original],packages:packaged?[{id:'pack',status:'completed',message:'Ready to download',
      created_at:'2026-12-16T12:00:00Z',progress:100,eta_seconds:null,
      result:{title:'Episode two',archive:'/api/studio/episodes/packs/pack/download',artifacts:['Captions.srt'],warnings:[],chapters:[]}}]:[]},headers});
  });

  await page.goto(entry);
  await page.getByRole('button',{name:'Episode delivery',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Episode delivery',exact:true});
  await dialog.getByLabel('Episode title').fill('Episode two');
  await dialog.getByLabel('Suggested portrait clips').selectOption('2');
  await dialog.getByRole('button',{name:'Build episode package',exact:true}).click();
  await expect(dialog.getByRole('link',{name:'Download ZIP'})).toBeVisible();
  await dialog.getByRole('button',{name:'Share for review',exact:true}).click();
  await dialog.getByRole('button',{name:'Create review link',exact:true}).click();
  await expect(dialog.getByLabel('Review URL')).toHaveValue(/#local-scoped-test-fragment$/);
  await dialog.getByRole('button',{name:'Compare versions',exact:true}).click();
  await expect(dialog.getByText('Matched by the original recording')).toBeVisible();
  await dialog.getByRole('button',{name:'Play B',exact:true}).click();
  await expect(dialog.getByLabel('Version B preview')).toBeVisible();
  await dialog.getByRole('button',{name:'Share for review',exact:true}).click();
  await expect(dialog.getByLabel('Review URL')).toHaveValue(/#local-scoped-test-fragment$/);
});
