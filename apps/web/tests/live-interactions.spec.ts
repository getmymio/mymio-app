import {expect,test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';
import type {InteractionSettings,InteractionSnapshot} from '../src/components/live-interactions-types';

const path='/api/production/interactions';
const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Production-Tools',
  'Access-Control-Allow-Methods':'GET, POST, PUT, OPTIONS'};

test('builds and privately rehearses a snowball interaction before opting in to its OBS output',async({page})=>{
  await mockHeart(page);
  const settings:InteractionSettings={revision:0,enabled:false,layers:[],recipes:[]};
  const data:InteractionSnapshot={settings,paused:false,pending:0,history:[],scoreboard:[],counters:{},timer_end_ms:null,
    overlay_url:path+'/output/',portrait_url:path+'/output/?format=portrait',preview_url:path+'/preview/',buttons:[],
    obs_scenes:['Game capture','Break'],obs_scene:'Game capture'};
  const changes:string[]=[];
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith(path),route=>{
    const req=route.request();
    const target=new URL(req.url()).pathname.slice(path.length);
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(target==='/preview/')return route.fulfill({headers:cors,body:'<p>This is a private overlay</p>',contentType:'text/html'});
    if(req.method()==='PUT'){
      changes.push('save');
      const next=req.postDataJSON() as InteractionSettings;
      data.settings={...next,revision:next.revision+1};
    }
    if(target==='/rehearse'){
      changes.push('rehearse');
      const sample=req.postDataJSON();
      expect(sample.sample.actor).toBe('Sample chatter');
      expect(sample.recipe.name).toBe('Throw snowballs');
      expect(sample.layers).toHaveLength(3);
      return route.fulfill({headers:cors,json:{trace:[{step:'spawn',status:'simulated',message:'Three snowballs would appear.'}],
        actions:[],scoreboard:[],counters:{},timer_end_ms:null,preview_url:path+'/preview/?token=test'}});
    }
    if(target==='/obs'){
      changes.push('obs');
      expect(req.postDataJSON()).toEqual({scene:'Game capture',format:'portrait'});
      return route.fulfill({headers:cors,json:{scene:'Game capture'}});
    }
    if(target==='/control'){
      changes.push('control');
      expect(req.postDataJSON()).toEqual({action:'pause_clear'});
      data.paused=true;
    }
    return route.fulfill({headers:cors,json:data});
  });

  await page.goto(prefix+'/streamer/#live-interactions');
  const panel=page.locator('#live-interactions');
  await panel.getByRole('button',{name:'Snowball challenge'}).click();
  const modal=page.getByRole('dialog',{name:'Interaction builder'});
  await expect(modal.getByRole('heading',{name:'Throw snowballs'})).toBeVisible();
  await expect(modal.getByRole('button',{name:/Spawn props/})).toBeVisible();

  await modal.getByRole('button',{name:'Scene & motion'}).click();
  await modal.getByRole('button',{name:'Portrait',exact:true}).click();
  await modal.getByRole('button',{name:'Move Snowball target'}).focus();
  await page.keyboard.press('ArrowRight');
  await expect(modal.getByRole('button',{name:'Move Snowball target'})).toHaveAttribute('data-selected','true');

  await modal.getByRole('button',{name:'Rehearsal',exact:true}).click();
  await modal.getByLabel('Viewer display name').fill('Sample chatter');
  await modal.getByRole('button',{name:'Run private rehearsal'}).click();
  await expect(modal.getByText('Three snowballs would appear.')).toBeVisible();
  expect(changes).toEqual(['rehearse']);
  expect(data.settings.enabled).toBe(false);

  await modal.getByRole('button',{name:'Save setup'}).click();
  await expect(modal.getByText('Interaction setup saved.')).toBeVisible();
  expect(data.settings.layers[0].portrait?.x).toBe(.51);
  await modal.getByRole('button',{name:'Close',exact:true}).click();
  await expect(modal).toBeHidden();
  await panel.getByText('OBS output',{exact:true}).click();
  await panel.getByRole('combobox',{name:'Canvas',exact:true}).selectOption('portrait');
  await expect(panel.getByLabel('Browser Source URL')).toHaveValue(HEART+path+'/output/?format=portrait');
  await panel.getByRole('button',{name:'Add to OBS',exact:true}).click();
  await expect(panel.getByText('Interaction Browser Source added to Game capture.')).toBeVisible();
  await panel.getByRole('button',{name:'Enable saved rules'}).click();
  await expect(panel.getByRole('button',{name:'Switch off'})).toBeVisible();
  await panel.getByRole('button',{name:'Pause and clear'}).click();
  await expect(panel.getByRole('button',{name:'Resume effects'})).toBeVisible();
  expect(changes).toEqual(['rehearse','save','obs','save','control']);
});
