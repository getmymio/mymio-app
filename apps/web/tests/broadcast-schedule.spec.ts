import {expect,test} from '@playwright/test';
import {HEART,mockHeart} from './heart-fixture';

test('a streamer saves a show and playlist preset, confirms OBS arming, then cancels the playback',async({page})=>{
  await mockHeart(page);
  const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
  const api='/api/broadcast-schedule', id='a'.repeat(32),plan='b'.repeat(32),video='c'.repeat(32);
  const stamp=()=>new Date().toISOString();
  const headers={'access-control-allow-origin':'*','access-control-allow-headers':'content-type,x-mymio-broadcast-schedule',
    'access-control-allow-methods':'GET,POST,PUT,DELETE,OPTIONS'};
  let state={events:[] as Record<string,unknown>[],presets:[] as Record<string,unknown>[],plans:[{id:plan,title:'Friday run of show'}],
    providers:{youtube:true,twitch:false,restream:true},obs:{connected:true,program:'Camera',scenes:['Camera','Playlist']},writable:true,server_time:stamp()};
  let armCount=0,stopCount=0;
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith(api),route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    if(path===api)return route.fulfill({headers,json:state});
    if(path===api+'/videos')return route.fulfill({headers,json:{videos:[{id:video,kind:'export',title:'Opening video',duration:90}]}});
    if(path===api+'/presets'){
      const preset={...request.postDataJSON(),id};
      state={...state,presets:[preset]};
      return route.fulfill({headers,json:preset});
    }
    if(path===api+'/events'){
      const wanted=request.postDataJSON();
      expect(wanted.clips).toEqual([{id:video,kind:'export'}]);
      const row={...wanted,id,revision:1,ends_at:new Date(Date.parse(wanted.scheduled_at)+3600000).toISOString(),status:'planned',external:{}};
      state={...state,events:[row]};
      return route.fulfill({status:201,headers,json:row});
    }
    if(path.endsWith('/review'))return route.fulfill({headers,json:{messages:[],checklist:['Check microphone']}});
    if(path.endsWith('/arm')){
      armCount++;
      expect(request.postDataJSON()).toEqual({scene:'Playlist',expected_program:'Camera',late:'skip',confirm:true});
      state.events[0]={...state.events[0],status:'armed',revision:2};
    }else if(path.endsWith('/stop')){
      stopCount++;
      state.events[0]={...state.events[0],status:'cancelled',revision:3};
    }
    return route.fulfill({headers,json:state.events[0]});
  });
  await page.goto(prefix+'/streamer/');
  await page.getByRole('button',{name:'Schedule a show',exact:true}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('Show title',{exact:true}).fill('Friday watch party');
  await dialog.getByText('Show notes and production',{exact:true}).click();
  await dialog.getByRole('combobox',{name:'Cue Cards plan'}).selectOption(plan);
  await dialog.getByRole('combobox',{name:'Opening OBS scene'}).selectOption('Camera');
  await dialog.getByText('Video playlist',{exact:false}).click();
  await dialog.getByRole('combobox',{name:'Studio video'}).selectOption('export:'+video);
  await dialog.getByRole('button',{name:'Add video'}).click();
  await dialog.getByText('Reuse this setup',{exact:true}).click();
  await dialog.getByLabel('Preset name',{exact:true}).fill('Weekly watch party');
  await dialog.getByRole('button',{name:'Save setup as preset'}).click();
  await expect.poll(()=>state.presets.length).toBe(1);
  await dialog.getByRole('button',{name:'Save show',exact:true}).click();
  const row=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Friday watch party'})});
  await row.getByRole('button',{name:'Review show'}).click();
  await expect(dialog.getByRole('link',{name:'Open the Cue Cards plan'})).toHaveAttribute('href',new RegExp(`cue-cards/\\?plan=${plan}$`));
  await expect(dialog.getByText('Check microphone')).toBeVisible();
  await dialog.getByRole('button',{name:'Arm OBS playlist',exact:true}).click();
  await dialog.getByRole('combobox',{name:'Playlist scene'}).selectOption('Playlist');
  await expect(dialog.getByRole('button',{name:'Arm OBS playlist'})).toBeDisabled();
  await dialog.getByLabel('I want this playlist to appear on the live output automatically.').check();
  await dialog.getByRole('button',{name:'Arm OBS playlist'}).click();
  await expect(row.getByText('OBS armed',{exact:false})).toBeVisible();
  await row.getByRole('button',{name:'Cancel OBS playback'}).click();
  await expect(row.getByText('Playback cancelled',{exact:false})).toBeVisible();
  expect(armCount).toBe(1);
  expect(stopCount).toBe(1);
});
