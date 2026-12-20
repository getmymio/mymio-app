import {expect,test} from '@playwright/test';
import {resolve} from 'node:path';
import {HEART,mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const guest=HEART+'/api/guest-room';
const outputs=HEART+'/api/broadcast-outputs';

test('Guest Room makes remote setup visible and gates OBS until the guest is ready',async({page})=>{
  await mockHeart(page);
  const room={id:'live-room',name:'Ada',status:'waiting',invite_url:'http://127.0.0.1:8773/guest/#ticket',
    invite_taken:false,obs_path:'/api/guest-room/output/program',call_url:'https://vdo.ninja/',messages:[]};
  let state={room:null as typeof room|null,local_address:'http://127.0.0.1:8773',port:8773,public_address:null as string|null,
    tunnel:'off',cloudflared:false,cloudflared_installable:true,message:null,recordings:[]};
  await page.route(guest,route=>route.fulfill({json:state}));
  await page.route(guest+'/open',route=>{
    expect(route.request().headers()['x-mymio-guest-room']).toBe('1');
    expect(route.request().postDataJSON()).toEqual({name:'Ada',public_address:null});
    state={...state,room};
    return route.fulfill({json:state});
  });
  await page.route(guest+'/cloudflare',route=>{
    state={...state,public_address:'https://mymio-test.trycloudflare.com',tunnel:'ready',
      room:{...room,invite_url:'https://mymio-test.trycloudflare.com/guest/#ticket'}};
    return route.fulfill({json:state});
  });
  await page.route(guest+'/stage/show',route=>{
    state={...state,room:{...room,status:'on_air',invite_taken:true}};
    return route.fulfill({json:state});
  });
  await page.route(guest+'/close',route=>{
    state={...state,room:null};
    return route.fulfill({json:state});
  });
  await page.goto(prefix+'/sandbox/');
  await page.getByRole('tab',{name:'Guest Room'}).click();
  await page.getByLabel('Guest’s display name').fill('Ada');
  await page.getByRole('button',{name:'Open room',exact:true}).click();
  await expect(page.getByRole('button',{name:'Bring on screen'})).toBeDisabled();
  await page.getByRole('button',{name:'Set up Cloudflare invite link'}).click();
  await expect(page.getByLabel('Guest invite link',{exact:true})).toHaveValue(/https:\/\/mymio-test\.trycloudflare\.com/);
  state={...state,room:{...state.room!,status:'ready',invite_taken:true}};
  await page.getByRole('button',{name:'Bring on screen'}).click();
  await expect(page.getByRole('button',{name:'Take off screen'})).toBeVisible();
  await page.getByRole('button',{name:'Close room',exact:true}).click();
  await page.getByRole('button',{name:'End room',exact:true}).click();
  await expect(page.getByRole('button',{name:'Open room',exact:true})).toBeVisible();
});

test('Guest Room assigns a separate invite and OBS controls to each guest',async({page})=>{
  await mockHeart(page);
  const makeGuest=(id:string,name:string,slot:number,status:string)=>({id,name,slot,status,
    invite_url:'http://127.0.0.1:8773/guest/#'+id,invite_taken:status!=='waiting',
    obs_path:'/api/guest-room/output/program',call_url:'https://vdo.ninja/',messages:[],
    camera_path:'/api/guest-room/output/guest-'+slot,screen_path:'/api/guest-room/output/screen-'+slot});
  const ada=makeGuest('first-guest','Ada',1,'ready');
  const alex=makeGuest('second-guest','Alex',2,'waiting');
  let state={room:ada,guests:[ada],guest_limit:4,layout:'grid',local_address:'http://127.0.0.1:8773',
    port:8773,public_address:null,tunnel:'off',cloudflared:false,cloudflared_installable:true,message:null,recordings:[]};
  await page.route(guest,route=>route.fulfill({json:state}));
  await page.route(guest+'/guests',route=>{
    expect(route.request().postDataJSON()).toEqual({name:'Alex',title:'Co-host',public_address:null});
    state={...state,guests:[ada,alex]};
    return route.fulfill({json:state});
  });
  await page.route(guest+'/guests/first-guest/stage/show',route=>{
    const onAir={...ada,status:'on_air'};
    state={...state,room:onAir,guests:[onAir,alex]};
    return route.fulfill({json:state});
  });
  await page.goto(prefix+'/sandbox/');
  await page.getByRole('tab',{name:'Guest Room'}).click();
  await page.getByRole('button',{name:'Invite guest',exact:true}).click();
  await page.getByLabel('Guest’s display name').fill('Alex');
  await page.getByLabel('Title or role').fill('Co-host');
  await page.getByRole('button',{name:'Create invite',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Invite Alex'})).toBeVisible();
  await expect(page.getByLabel('Local test link',{exact:true})).toHaveValue(alex.invite_url);
  await expect(page.getByRole('button',{name:'Bring on screen'})).toBeDisabled();
  await page.getByRole('group',{name:'Guests'}).getByRole('button',{name:/Ada/}).click();
  await page.getByRole('button',{name:'Bring on screen'}).click();
  await expect(page.getByRole('button',{name:'Take off screen'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Spotlight Ada'})).toBeEnabled();
  await expect(page.getByRole('group',{name:'Guests'}).getByRole('button',{name:/Alex.*Waiting/i})).toBeVisible();
});

test('a guest can dismiss a private backstage cue and receive it again',async({page})=>{
  const assets=resolve(__dirname,'../../../core/mymio_heart/guest_assets');
  let messages:{id:string;sender:string;text:string}[]=[];
  await page.route('**/guest/',route=>route.fulfill({path:resolve(assets,'guest.html'),contentType:'text/html'}));
  await page.route('**/guest/guest.*',route=>{
    const path=new URL(route.request().url()).pathname;
    const script=path.endsWith('.js');
    return route.fulfill({path:resolve(assets,script?'guest.js':'guest.css'),contentType:script?'text/javascript':'text/css'});
  });
  await page.route('**/guest/guest-iso.js',route=>route.fulfill({body:'',contentType:'text/javascript'}));
  await page.route('https://vdo.ninja/**',route=>route.fulfill({body:'Video fixture',contentType:'text/html'}));
  await page.route('**/guest-api/**',route=>route.fulfill({json:{ticket:'approved-guest',call_url:'https://vdo.ninja/',messages}}));
  await page.goto('/guest/#'+('a'.repeat(32)));
  await page.getByRole('button',{name:'Join backstage'}).click();
  await expect(page.getByRole('button',{name:'My camera and mic are ready'})).toBeVisible();
  const text='Ready in 30 seconds';
  messages=[{id:'cue1',sender:'host',text}];
  const cue=page.locator('#cue');
  await expect(cue).toContainText(text);
  await page.getByRole('button',{name:'Dismiss cue'}).click();
  await expect(cue).toBeHidden();
  messages=[...messages,{id:'cue2',sender:'host',text}];
  await expect(cue).toBeVisible();
});

test('broadcast status distinguishes sending from confirmed live and hides the relay token',async({page})=>{
  await mockHeart(page);
  const main={status:'sending',platform:'relay',watch_url:'',duration_ms:59800,dropped_frames:0};
  let relay='off';
  await page.route(outputs,route=>route.fulfill({json:{main,restream:relay,destinations:relay==='off'?[]:[
    {id:4,name:'YouTube Gaming',url:'https://www.youtube.com/@example',status:'sending',bitrate:4000000,platform_live:true},
    {id:6,name:'Second destination',url:null,status:'connecting',bitrate:null,platform_live:null},
  ]}}));
  await page.route(outputs+'/restream',route=>{
    expect(route.request().postDataJSON()).toEqual({token:'mock-token-for-testing'});
    relay='connected';
    return route.fulfill({json:{main,restream:relay,destinations:[
      {id:4,name:'YouTube Gaming',url:'https://www.youtube.com/@example',status:'sending',bitrate:4000000,platform_live:true},
      {id:6,name:'Second destination',url:null,status:'connecting',bitrate:null,platform_live:null},
    ]}});
  });
  await page.goto(prefix+'/streamer/');
  await page.getByText('Broadcast outputs',{exact:true}).click();
  await expect(page.getByRole('heading',{name:'Stream relay'})).toBeVisible();
  await page.getByText('Connect Restream status',{exact:true}).click();
  await page.getByLabel('Access token').fill('mock-token-for-testing');
  await page.getByRole('button',{name:'Connect status',exact:true}).click();
  await expect(page.getByText('Live at destination',{exact:false})).toBeVisible();
  await expect(page.getByText('Connecting',{exact:true})).toBeVisible();
  await expect(page.getByLabel('Access token')).toHaveCount(0);
});

test('destination controls confirm the selected channel and rehearsal only reads status',async({page})=>{
  await mockHeart(page);
  const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Broadcast-Outputs',
    'Access-Control-Allow-Methods':'GET, PUT, OPTIONS'};
  const main={status:'offline',platform:'relay',watch_url:'',duration_ms:null,dropped_frames:null};
  const controls={manage:true,channel_controls:true,event_controls:true};
  const destinations=[{id:42,name:'YouTube Gaming',url:null,status:'offline',bitrate:null,platform_live:null,active:true,platform_id:5,event_supported:true},
    {id:77,name:'Another destination',url:null,status:'offline',bitrate:null,platform_live:null,active:true,platform_id:1,event_supported:false}];
  let writes=0;
  let checks=0;
  const snapshot=()=>({main,restream:'connected',relay_controls:controls,plans:[],destinations});
  await page.route(outputs,route=>route.fulfill({json:snapshot(),headers}));
  await page.route(outputs+'/restream/channels/42',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
    expect(route.request().method()).toBe('PUT');
    expect(route.request().postDataJSON()).toEqual({active:false,confirm:true});
    destinations[0].active=false;writes++;
    return route.fulfill({json:snapshot(),headers});
  });
  await page.route(outputs+'/rehearsal',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers});
    expect(route.request().method()).toBe('GET');
    checks++;
    return route.fulfill({json:{rules:[{title:'OBS program',state:'ready',detail:'Guest lobby'},
      {title:'On-air status',state:'ready',detail:'The primary OBS output is off air.'}],frame:null,
      has_active_output:false,preset:null,checked_at:0},headers});
  });
  await page.goto(prefix+'/streamer/');
  await page.getByText('Broadcast outputs',{exact:true}).click();
  await page.getByRole('button',{name:'Rehearse privately'}).click();
  const rehearsal=page.getByRole('dialog',{name:'Private output rehearsal'});
  await expect(rehearsal.getByText('Guest lobby')).toBeVisible();
  expect(checks).toBeGreaterThan(0);
  expect(writes).toBe(0);
  await rehearsal.getByRole('button',{name:'Close rehearsal'}).click();
  await page.getByRole('button',{name:'Disable YouTube Gaming'}).click();
  const confirm=page.getByRole('dialog',{name:'Disable YouTube Gaming?'});
  await expect(confirm).toBeVisible();
  expect(writes).toBe(0);
  await confirm.getByRole('button',{name:'Cancel',exact:true}).click();
  await page.getByRole('button',{name:'Disable YouTube Gaming'}).click();
  await confirm.getByRole('button',{name:'Confirm disable'}).click();
  await expect(page.getByText('Restream accepted the routing change for YouTube Gaming.')).toBeVisible();
  expect(writes).toBe(1);
  await expect(page.getByRole('button',{name:'Disable Another destination'})).toBeVisible();
});
