import {expect,test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const base='/api/obs-audio-mixer';

test('OBS audio mixer auditions routing and protects only the selected sources',async({page})=>{
  await mockHeart(page);
  const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'content-type,x-mymio-audio-mixer',
    'Access-Control-Allow-Methods':'GET, POST, PATCH, OPTIONS'};
  const inputs=[{name:'Studio mic',gain_db:-8,muted:false,tracks:[1,3],monitor:'off'}];
  let privacy:null|{scene:string;verified:boolean;interrupted:boolean;sources:string[];visuals:string[];issues:string[];changed_in_obs:string[]}=null;
  const writes:string[]=[];
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith(base),async route=>{
    const req=route.request();
    const action=new URL(req.url()).pathname.slice(base.length);
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    const status={connected:true,scene:'Gaming',privacy,message:'',duck_active:false};
    if(req.method()==='GET')return route.fulfill({headers:cors,json:action==='/meters'?
      {...status,levels:{'Studio mic':-9}}:{...status,collection:'Stream',scenes:['Gaming'],inputs,
        visuals:[{id:34,name:'Camera crop',enabled:true,uuid:'cam-id'}],presets:{},duck:{},receipts_paired:true,
        routing:{stream_track:1,recording_tracks:[1],vod_track:3}}});
    writes.push(action);
    expect(req.headers()['x-mymio-audio-mixer']).toBe('1');
    if(action==='/input'){
      expect(req.postDataJSON()).toEqual({collection:'Stream',desired:{name:'Studio mic',monitor:'both'},expected:{name:'Studio mic',monitor:'off'}});
      inputs[0].monitor='both';
      return route.fulfill({headers:cors,json:inputs[0]});
    }
    if(action==='/privacy'){
      expect(req.postDataJSON()).toEqual({collection:'Stream',scene:'Gaming',sources:['Studio mic'],visuals:[34]});
      privacy={scene:'Gaming',verified:true,interrupted:false,sources:['Studio mic'],visuals:['Camera crop'],issues:[],changed_in_obs:[]};
      inputs[0].muted=true;
      return route.fulfill({headers:cors,json:{privacy,message:'OBS confirmed the selected privacy changes.'}});
    }
    expect(action).toBe('/privacy/restore');
    inputs[0].muted=false;
    privacy=null;
    return route.fulfill({headers:cors,json:{privacy,message:'Restored the confirmed OBS privacy changes.'}});
  });
  await page.goto(prefix+'/streamer/?tab=dashboard');
  const mixer=page.locator('#obs-audio-mixer');
  await mixer.getByText('OBS audio mixer',{exact:true}).click();
  await expect(mixer.getByText('Program · Gaming')).toBeVisible();
  await expect(mixer.getByRole('meter',{name:'Studio mic live peak'})).toHaveAttribute('value','-9');
  await mixer.getByText('Audio routing',{exact:false}).click();
  await mixer.getByLabel('Monitoring').selectOption('both');
  expect(writes).toEqual([]);
  await mixer.getByRole('button',{name:'Apply routing'}).click();
  await expect(mixer.getByText('OBS confirmed the change to Studio mic.')).toBeVisible();
  await mixer.getByText('Privacy Shield',{exact:true}).click();
  await mixer.getByRole('checkbox',{name:'Studio mic'}).check();
  await mixer.getByRole('checkbox',{name:'Camera crop'}).check();
  expect(writes).toEqual(['/input']);
  await mixer.getByRole('button',{name:'Mute and hide selected sources'}).click();
  await expect(mixer.getByText('Selected sources shielded')).toBeVisible();
  await expect(mixer.getByRole('button',{name:'Unmute Studio mic'})).toBeDisabled();
  await mixer.getByRole('button',{name:'Restore sources…'}).click();
  expect(writes).toEqual(['/input','/privacy']);
  await mixer.getByRole('button',{name:'Restore confirmed changes'}).click();
  await expect(mixer.getByText('Restored the confirmed OBS privacy changes.')).toBeVisible();
  expect(writes).toEqual(['/input','/privacy','/privacy/restore']);
});
