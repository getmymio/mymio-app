import {expect, test, type Page} from '@playwright/test';
import {HEART, mockHeart,silentWav} from './heart-fixture';
const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const entry=process.env.MYMIO_STUDIO_TEST_ENTRY??prefix+'/studio/';

const clip = {id:'Opening', title:'Opening play', url:'https://clips.twitch.tv/Opening', duration:20,
  views:11, video_id:'123', start:0};
const mediaUrl = 'https://production.assets.clips.twitchcdn.net/test-clip.mp4';
const library = {connected:true, channel:'studio_owner', can_download:true, can_read_markers:true, clips:[clip]};
async function openSources(page: Page) {
  await mockHeart(page);
  await page.route(HEART+'/api/studio/platforms/twitch/clips', route => route.fulfill({json:library}));
  await page.route(HEART+'/api/studio/platforms/twitch/clips/Opening/download', route => route.fulfill({json:{url:mediaUrl}}));
  await page.goto(entry+'?tool=sources');
  await page.getByRole('button',{name:'Twitch clips',exact:true}).click();
  await expect(page.getByText('Opening play', {exact:true})).toBeVisible();
}

test('Twitch file transfer reaches the editor, with a manual download when the CDN rejects browser reads', async ({page}) => {
  await openSources(page);
  await page.route(mediaUrl, route => route.abort('accessdenied'));
  await page.getByRole('button',{name:'Edit clip',exact:true}).click();
  await expect(page.getByRole('link',{name:'Save MP4'})).toHaveAttribute('href',mediaUrl);
  await expect(page.getByText(/browser could not open the clip directly/)).toBeVisible();
  await page.route(mediaUrl, route=>route.fulfill({body:Buffer.from('recording-placeholder'),contentType:'video/mp4'}));
  await page.getByRole('button',{name:'Edit clip',exact:true}).click();
  await expect(page.getByText('Opening play.mp4',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Open clip',exact:true})).toBeVisible();
});

test('a failed refresh keeps Twitch clips, the manual download and local import available',async({page})=>{
  await openSources(page);
  await page.route(mediaUrl,route=>route.abort('accessdenied'));
  await page.getByRole('button',{name:'Edit clip',exact:true}).click();
  const save=page.getByRole('link',{name:'Save MP4'});
  await expect(save).toBeVisible();
  await expect(page.getByRole('alert').filter({hasText:'browser could not open the clip directly'})).toBeVisible();

  let release!:()=>void;
  const gated=new Promise<void>(resolve=>{release=resolve;});
  await page.route(HEART+'/api/studio/platforms/twitch/clips',async route=>{
    await gated;
    return route.fulfill({status:502,json:{detail:'Twitch did not respond. Try again.'}});
  });
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  try {
    await expect(page.getByText('Refreshing Twitch…',{exact:true})).toBeVisible();
    await expect(page.getByRole('list',{name:'Twitch clips'})).toContainText(clip.title);
    await expect(save).toHaveAttribute('href',mediaUrl);
  }finally{release();}
  await expect(page.getByRole('alert').filter({hasText:'Showing the last loaded results. Twitch did not respond.'})).toBeVisible();
  await expect(save).toBeVisible();
  await expect(page.getByRole('button',{name:'Choose a local recording'})).toBeVisible();
});

test('a Twitch browser block retries through Mymio and opens the clip without a manual file pick',async({page})=>{
  await openSources(page);
  const base='/api/studio/video/sources',id='8'.repeat(32);
  const recording={id,name:'Opening play.mp4',duration:2,width:160,height:90,has_audio:true,media_url:base+'/'+id+'/media'};
  let imported=false;
  await page.route(HEART+base,r=>{
    if(r.request().method()!=='POST')return r.fulfill({json:{sources:imported?[recording]:[]}});
    imported=true;
    return r.fulfill({status:201,json:recording});
  });
  await page.route(HEART+recording.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(2)}));
  await page.route(mediaUrl,r=>r.abort('accessdenied'));
  await page.route(HEART+'/api/studio/platforms/twitch/clips/Opening/media',r=>{
    const allowed={'access-control-allow-origin':'*','access-control-allow-headers':'x-mymio-launchpad'};
    if(r.request().method()==='OPTIONS')return r.fulfill({status:204,headers:allowed});
    expect(r.request().headers()['x-mymio-launchpad']).toBe('1');
    return r.fulfill({headers:allowed,contentType:'video/mp4',body:Buffer.from('Retrieved on this computer')});
  });
  await page.getByRole('button',{name:'Edit clip',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Source monitor'})).toBeVisible();
  await expect(page.getByLabel('Recent recordings')).toHaveValue(id);
  expect(imported).toBe(true);
});

test('captures an OBS moment only after a click and opens the saved range directly in an edit',async({page})=>{
  await mockHeart(page);
  const id='1'.repeat(32),base='/api/studio/obs/replay',sources='/api/studio/video/sources';
  const replay={id,name:'League final.mkv',duration:25,width:1920,height:1080,has_audio:true,media_url:sources+'/'+id+'/media'};
  const writes:string[]=[];
  let running=false;
  await page.route(HEART+sources,route=>route.fulfill({json:{sources:writes.includes('/capture')?[replay]:[]}}));
  await page.route(HEART+sources+'/'+id,route=>route.fulfill({json:replay}));
  await page.route(HEART+replay.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav(25)}));
  await page.route(HEART+base+'**',async route=>{
    const path=new URL(route.request().url()).pathname.slice(base.length);
    if(route.request().method()==='POST'){
      expect(route.request().headers()['x-mymio-launchpad']).toBe('1');
      writes.push(path);
    }
    if(path==='/capture'||path==='/last'){await route.fulfill({status:201,json:replay});return;}
    if(path==='/start')running=true;
    await route.fulfill({json:{connected:true,active:running,message:''}});
  });
  await page.goto(entry+'?tool=video');
  await page.getByRole('button',{name:'Capture from OBS'}).click();
  await expect(page.getByText('Replay Buffer is stopped')).toBeVisible();
  expect(writes).toEqual([]);
  await page.getByRole('button',{name:'Start Replay Buffer',exact:true}).click();
  await expect(page.getByText('Replay Buffer is running')).toBeVisible();
  await page.getByRole('button',{name:'Save replay to Studio'}).click();
  await expect(page.getByRole('list',{name:'Captured replays'})).toContainText('League final.mkv');
  await expect(page.getByRole('status').filter({hasText:'Replay saved.'})).toBeVisible();
  await page.getByRole('button',{name:'Edit replay'}).click();
  await expect(page.getByRole('heading',{name:'Source monitor'})).toBeVisible();
  const cuts=page.getByRole('list',{name:'Cuts in export order'});
  await expect(cuts).toContainText('Full replay');
  await page.getByRole('button',{name:'Remove cut 1'}).click();
  await page.getByRole('button',{name:'Stream sources',exact:true}).click();
  await page.getByRole('button',{name:'Import last OBS replay'}).click();
  await expect(page.getByRole('list',{name:'Captured replays'}).getByRole('listitem')).toHaveCount(1);
  await page.getByRole('button',{name:'Edit replay'}).click();
  await expect(page.getByRole('region',{name:'Edit timeline'}).getByText('No cuts yet')).toBeVisible();
  expect(writes).toEqual(['/start','/capture','/last']);
});

test('a remote Launchpad replay appears in Recent recordings and preserves the current edit',async({page})=>{
  await mockHeart(page);
  const base='/api/studio/video/sources';
  const capture=(id:string,name:string)=>({id,name,origin:'obs_replay',duration:8,width:640,height:360,has_audio:true,media_url:base+'/'+id+'/media'});
  const first=capture('5'.repeat(32),'First replay.mp4'),second=capture('6'.repeat(32),'Second replay.mp4');
  let library:typeof first[]=[];
  let finishLookup!:()=>void;
  const initialLookup=new Promise<void>(resolve=>{finishLookup=resolve;});
  await page.route(HEART+base,async route=>{
    const recordings=library;
    await initialLookup;
    await route.fulfill({json:{sources:recordings}});
  });
  for(const replay of [first,second]){
    await page.route(HEART+base+'/'+replay.id,route=>route.fulfill({json:replay}));
    await page.route(HEART+replay.media_url,route=>route.fulfill({contentType:'audio/wav',body:silentWav(8)}));
  }
  await page.goto(entry+'?tool=video');
  try{await expect(page.getByRole('button',{name:'Checking recordings…'})).toBeDisabled();}
  finally{finishLookup();}
  await expect(page.getByRole('button',{name:'Check for saved replays'})).toBeEnabled();
  await page.getByRole('button',{name:'Check for saved replays'}).click();
  await expect(page.getByRole('status').filter({hasText:'No recordings found.'})).toBeVisible();
  library=[first];
  await page.getByRole('button',{name:'Check for saved replays'}).click();
  const recent=page.getByLabel('Recent recordings',{exact:true});
  await recent.selectOption(first.id);
  await expect(page.getByRole('list',{name:'Cuts in export order'})).toContainText('Full replay');
  await page.getByRole('button',{name:'Remove cut 1'}).click();
  library=[second,first];
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  await expect(recent.locator('option')).toHaveCount(2);
  await expect(recent).toHaveValue(first.id);
  await expect(page.getByRole('region',{name:'Edit timeline'}).getByText('No cuts yet')).toBeVisible();
  await recent.selectOption(second.id);
  await expect(page.getByRole('list',{name:'Cuts in export order'})).toContainText('Full replay');
});

test('OBS disconnection, a disabled profile and a failed capture all have a recovery path',async({page})=>{
  await mockHeart(page);
  const base='/api/studio/obs/replay';
  let status:{connected:boolean;active:boolean|null;message:string}={connected:false,active:null,message:'Disconnected'};
  await page.route(HEART+base,route=>route.fulfill({json:status}));
  await page.route(HEART+base+'/capture',route=>route.fulfill({status:409,json:{detail:'OBS saved the replay but Studio could not open the file. Choose the saved recording.'}}));
  await page.goto(entry+'?tool=sources');
  await expect(page.getByRole('link',{name:'Open OBS connection'})).toHaveAttribute('href',/streamer\/\?tab=connections#obs-connection-settings/);
  await expect(page.getByRole('button',{name:'Save replay to Studio'})).toHaveCount(0);
  status={connected:true,active:null,message:'Enable the Replay Buffer in OBS Settings → Output.'};
  await page.getByRole('button',{name:'Refresh status'}).click();
  await expect(page.getByText(status.message)).toBeVisible();
  await expect(page.getByRole('button',{name:'Start Replay Buffer'})).toHaveCount(0);
  status={connected:true,active:true,message:''};
  await page.getByRole('button',{name:'Refresh status'}).click();
  await page.getByRole('button',{name:'Save replay to Studio'}).click();
  await expect(page.getByLabel('OBS replay capture').getByRole('alert')).toContainText('could not open the file');
  await expect(page.getByRole('button',{name:'Import last OBS replay'})).toBeEnabled();
  const choose=page.waitForEvent('filechooser');
  await page.getByRole('button',{name:'Choose a local recording'}).click();
  await (await choose).setFiles({name:'Saved replay.mp4',mimeType:'video/mp4',buffer:Buffer.from('test footage')});
  await expect(page.getByText('Saved replay.mp4',{exact:true})).toBeVisible();
});

test('marker at the start of a broadcast and a Kick broadcast hand off recording-relative ranges', async ({page}) => {
  await openSources(page);
  await page.route(HEART+'/api/studio/platforms/twitch/markers', route => route.fulfill({json:{
    ...library,clips:[],markers:[{id:'one',title:'Start of final',video_id:'123',position:0}]}}));
  await page.getByRole('button',{name:'Twitch markers',exact:true}).click();
  await page.getByRole('button',{name:'Use marker',exact:true}).click();
  await expect(page.getByText('Start of final',{exact:true})).toBeVisible();
  await expect(page.getByText(/Twitch VOD 123/)).toBeVisible();
  await page.getByRole('button',{name:'Stream sources',exact:true}).click();
  const started = new Date(Date.now()-120_000).toISOString();
  await page.route(HEART+'/api/studio/platforms/kick',route=>route.fulfill({json:{connected:true,channel:'owner',
    can_read_channel:true,broadcast:{title:'League final',category:'Chess',live:true,started_at:started}}}));
  await page.getByRole('button',{name:'Kick broadcast',exact:true}).click();
  await page.getByRole('button',{name:'Mark the last 30 seconds',exact:true}).click();
  await expect(page.getByText('League final',{exact:true})).toBeVisible();
  await expect(page.getByText(/Kick broadcast /)).toBeVisible();
});

test('an expired account shows the reconnect form and keeps local footage available',async ({page}) => {
  await openSources(page);
  await page.route(HEART+'/api/studio/platforms/twitch/clips/Opening/download',route=>route.fulfill({
    status:401,json:{detail:'Twitch expired or rejected the connection. Reconnect on the desktop.'}}));
  await page.getByRole('button',{name:'Edit clip',exact:true}).click();
  await expect(page.getByLabel('Twitch user access token')).toBeFocused();
  await expect(page.getByRole('button',{name:'Choose a local recording'})).toBeVisible();
});

test('source navigation restores a shared link, browser history and a rejected permission upgrade',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+'/api/studio/platforms/twitch/clips',r=>r.fulfill({json:{...library,can_download:false}}));
  await page.route(HEART+'/api/studio/platforms/kick',r=>r.fulfill({json:{connected:false,channel:null}}));
  await page.route(HEART+'/api/launchpad/twitch',r=>{
    expect(r.request().postDataJSON()).toEqual({token:'test-token',studio_task:'download'});
    return r.fulfill({status:409,json:{detail:'This token would remove channel permissions. Your current connection is still active.'}});
  });
  await page.goto(entry+'?tool=sources&source=clips');
  const clips=page.getByRole('button',{name:'Twitch clips',exact:true});
  await expect(clips).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'Kick broadcast',exact:true}).click();
  await expect(page).toHaveURL(/source=kick/);
  await page.goBack();
  await expect(clips).toHaveAttribute('aria-pressed','true');
  await page.reload();
  await expect(clips).toHaveAttribute('aria-pressed','true');
  await page.getByText('Enable clip downloads',{exact:true}).click();
  await page.getByLabel('Twitch user access token').fill('test-token');
  await page.getByRole('button',{name:'Update connection'}).click();
  await expect(page.getByRole('alert').filter({hasText:'current connection is still active'})).toBeVisible();
  await expect(page.getByText('Connected as studio_owner.')).toBeVisible();
});

test('a saved replay can be reopened from capture after a reload with OBS offline',async({page})=>{
  await mockHeart(page);
  const base='/api/studio/video/sources',id='7'.repeat(32);
  const replay={id,name:'Earlier final.mp4',origin:'obs_replay',duration:8,width:160,height:90,has_audio:true,media_url:base+'/'+id+'/media'};
  await page.route(HEART+'/api/studio/obs/replay',r=>r.fulfill({json:{connected:false,active:null,message:''}}));
  await page.route(HEART+base,r=>r.fulfill({json:{sources:[replay]}}));
  await page.route(HEART+base+'/'+id,r=>r.fulfill({json:replay}));
  await page.route(HEART+replay.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(8)}));
  await page.goto(entry+'?tool=sources');await page.reload();
  await expect(page.getByRole('list',{name:'Captured replays'})).toContainText(replay.name);
  await page.getByRole('button',{name:'Edit replay'}).click();
  await expect(page.getByRole('list',{name:'Cuts in export order'})).toContainText('Full replay');
});

test('removing a replay in another tab clears a stale result and offers a local file',async({page})=>{
  await mockHeart(page);
  const base='/api/studio/video/sources',id='9'.repeat(32);
  const replay={id,name:'Removed replay.mp4',origin:'obs_replay',duration:8,width:160,height:90,has_audio:true,media_url:base+'/'+id+'/media'};
  await page.route(HEART+'/api/studio/obs/replay',r=>r.fulfill({json:{connected:false,active:null,message:''}}));
  await page.route(HEART+base,r=>r.fulfill({json:{sources:[replay]}}));
  await page.route(HEART+base+'/'+id,r=>r.fulfill({status:404,json:{detail:'Recording removed'}}));
  await page.goto(entry+'?tool=sources');
  await page.getByRole('button',{name:'Edit replay Removed replay.mp4',exact:true}).click();
  await expect(page.getByLabel('OBS replay capture').getByRole('alert')).toContainText('Choose its original file');
  await expect(page.getByRole('list',{name:'Captured replays'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Choose a local recording'})).toBeVisible();
});

test('a completed OBS recording appears live and opens a blank edit for a long recording',async({page})=>{
  await mockHeart(page);
  const endpoint='/api/studio/obs/recordings',base='/api/studio/video/sources',id='3'.repeat(32);
  const recording={id,name:'Friday VOD.mp4',origin:'obs_recording',duration:3600,width:160,height:90,has_audio:true,media_url:base+'/'+id+'/media'};
  let enabled=false,ready=false;
  let captureSignal:()=>void = ()=>{throw Error('Studio did not subscribe to capture events.');};
  await page.routeWebSocket('ws://127.0.0.1:8765/ws/events',socket=>{
    captureSignal=()=>socket.send(JSON.stringify({type:'studio_recordings_changed'}));
    socket.send(JSON.stringify({type:'connected'}));
  });
  await page.route(HEART+'/api/studio/obs/replay',r=>r.fulfill({json:{connected:true,active:false,message:''}}));
  await page.route(HEART+endpoint,r=>{
    if(r.request().method()==='PUT'){
      expect(r.request().postDataJSON()).toEqual({enabled:true});
      enabled=true;
    }
    return r.fulfill({json:{enabled,status:ready?'ready':'idle',can_import:false,
      message:ready?'Recording ready in Studio’s Recent recordings.':'Finish a recording in OBS.'}});
  });
  await page.route(HEART+base,r=>r.fulfill({json:{sources:ready?[recording]:[]}}));
  await page.route(HEART+base+'/'+id,r=>r.fulfill({json:recording}));
  await page.route(HEART+recording.media_url,r=>r.fulfill({contentType:'audio/wav',body:silentWav(1)}));
  await page.goto(entry+'?tool=sources');
  await page.getByText('Finished OBS recordings',{exact:true}).click();
  const automatic=page.getByRole('checkbox',{name:'Automatically import finished recordings'});
  await automatic.check();
  await expect.poll(()=>enabled).toBe(true);
  await expect(automatic).toBeChecked();
  ready=true;
  captureSignal();
  await expect(page.getByRole('list',{name:'Finished OBS recordings'})).toContainText(recording.name);
  await page.getByRole('button',{name:'Edit recording '+recording.name}).click();
  await expect(page.getByRole('heading',{name:'Source monitor'})).toBeVisible();
  await expect(page.getByRole('region',{name:'Edit timeline'}).getByText('No cuts yet')).toBeVisible();
});
