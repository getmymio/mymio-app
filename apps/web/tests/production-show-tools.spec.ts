import {expect,test} from '@playwright/test';
import {resolve} from 'node:path';
import {HEART,mockHeart} from './heart-fixture';

const prefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';
const api=HEART+'/api/production';

const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type, X-Mymio-Production-Tools',
  'Access-Control-Allow-Methods':'GET, POST, PUT, DELETE, OPTIONS'};

test('the producer checks live status, opens an OBS projector and plays a saved cue list',async({page})=>{
  await mockHeart(page);
  const obs={connected:true,studio_mode:true,program:'Desk',preview:'Guests',scenes:['Desk','Guests','Media'],collection:'Show',holding:null};
  const media={id:'c'.repeat(32),kind:'recording',title:'Intro.mp4',duration:5};
  const id='b'.repeat(32);
  let saved:Record<string,unknown>[]=[];
  let playing=false;
  const desk=()=>({playlists:saved,active:playing?{identifier:id,target:'Media',index:0,clips:1,title:'Intro.mp4',phase:'Playing',paused:false,elapsed:900,length:5000,pass_number:1}:null,message:''});
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/obs-production'),route=>{
    if(new URL(route.request().url()).pathname.endsWith('/frames'))return route.fulfill({headers:cors,json:{program:{name:'Desk',image:null},preview:{name:'Guests',image:null}}});
    return route.fulfill({headers:cors,json:obs});
  });
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/monitor'),route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(path.endsWith('/projectors'))return route.fulfill({headers:cors,json:{monitors:[{index:1,name:'Studio display',width:1920,height:1080}],sources:obs.scenes}});
    if(path.endsWith('/projector')){
      expect(request.postDataJSON()).toEqual({view:'program',source:'',monitor:1,monitor_name:'Studio display'});
      return route.fulfill({headers:cors,json:{message:'Projector opened in OBS.'}});
    }
    return route.fulfill({headers:cors,json:{queue:{held:2,queued:3},streaming:true,reconnecting:false,recording:true,paused:false,fps:60,render_skips:1,encode_skips:0,levels:{Mic:-18}}});
  });
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/media-playlist'),route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(path.endsWith('/assets'))return route.fulfill({headers:cors,json:[media]});
    if(path.endsWith('/lists')){
      const value=request.postDataJSON();
      expect(value.name).toBe('Opening clips');
      expect(value.scene).toBe('Media');
      expect(value.clips[0].id).toBe(media.id);
      saved=[{id,...value}];
      return route.fulfill({headers:cors,json:{id,...desk()}});
    }
    if(path.endsWith('/play')){
      expect(request.postDataJSON()).toEqual({identifier:id,expected_program:'Desk',index:0});
      playing=true;
    }
    if(path.endsWith('/control/stop'))playing=false;
    return route.fulfill({headers:cors,json:desk()});
  });
  await page.goto(prefix+'/streamer/?tab=dashboard');
  await page.getByRole('button',{name:'Producer monitor',exact:true}).click();
  const view=page.getByRole('dialog',{name:'Producer monitor'});
  await expect(view.getByText('3 queued · 2 held')).toBeVisible();
  await view.getByText('Open an OBS projector',{exact:true}).click();
  await view.getByRole('combobox',{name:'Display',exact:true}).selectOption('1');
  await view.getByRole('button',{name:'Open projector',exact:true}).click();
  await expect(view.getByText('Projector opened in OBS.')).toBeVisible();
  await view.getByRole('button',{name:'Close dialog'}).click();
  await page.getByRole('button',{name:'Media playlists',exact:true}).click();
  const player=page.getByRole('dialog',{name:'Media playlists'});
  await player.getByRole('button',{name:'New playlist'}).click();
  await player.getByLabel('Playlist name').fill('Opening clips');
  await player.getByRole('combobox',{name:'OBS scene',exact:true}).selectOption('Media');
  await player.getByRole('combobox',{name:'Reuse saved media',exact:true}).selectOption(`recording/${media.id}`);
  await player.getByRole('button',{name:'Add to playlist'}).click();
  await player.getByRole('button',{name:'Save playlist'}).click();
  await player.getByRole('button',{name:'Play in OBS'}).click();
  await expect(player.getByRole('button',{name:'Stop playlist'})).toHaveCount(0);
  await player.getByRole('button',{name:'Confirm playback'}).click();
  await expect(player.getByRole('progressbar',{name:'Current clip progress'})).toBeVisible();
  await player.getByRole('button',{name:'Stop playlist'}).click();
  await expect(player.getByRole('progressbar',{name:'Current clip progress'})).toHaveCount(0);
});

test('a streamer saves a show, reviews its settings, rehearses it and restores the previous setup',async({page})=>{
  await mockHeart(page);
  const choices={profile:'Broadcast',collection:'Desk',scene:'Welcome',cue_plan:null,board:null,output_plan:null,voice:null,look:null};
  const original={...choices,profile:'Personal'};
  const setup={id:'interview',name:'Interview night',choices,checked:[] as string[],version:'a'.repeat(64)};
  const previous={id:null,name:'Previous workspace',choices:original};
  const token='b'.repeat(64);
  let saved=false,active=false,blocked=false;
  const workspace=()=>({
    setups:saved?[setup]:[],active:active?setup:null,previous:active?previous:null,recovery:false,
    current:active?choices:original,resources:{cue_plan:[],board:[],output_plan:[],voice:[],look:[]},
    obs:{current:original,profile:['Personal','Broadcast'],collection:['Desk'],scene:['Welcome']},
    blocked:null,checklist_labels:{sound:'Listen to the microphone, scene audio and an alert'},
  });
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/setups'),route=>{
    const request=route.request(), path=new URL(request.url()).pathname;
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(path.includes('/review/')){
      const restore=path.endsWith('/previous');
      return route.fulfill({headers:cors,json:{
        target:restore?previous:setup,token,
        reasons:blocked?['Stop active broadcasts before switching setups.']:[],
        changes:[{key:'profile',before:restore?'Broadcast':'Personal',after:restore?'Personal':'Broadcast'}],
      }});
    }
    if(path.endsWith('/apply')){
      expect(request.postDataJSON()).toEqual({setup:active?'previous':'interview',token});
      active=!active;
      return route.fulfill({headers:cors,json:workspace()});
    }
    if(path.endsWith('/checklist')){
      expect(request.postDataJSON()).toEqual({items:['sound'],expected:setup.version});
      setup.checked=['sound'];
      return route.fulfill({headers:cors,json:setup});
    }
    if(request.method()==='POST'){
      expect(request.postDataJSON()).toEqual({name:setup.name,choices,expected:null});
      saved=true;
      return route.fulfill({headers:cors,json:setup});
    }
    return route.fulfill({headers:cors,json:workspace()});
  });
  await page.goto(prefix+'/streamer/?tab=dashboard');
  const panel=page.locator('#production-setups');
  await panel.locator(':scope > summary').click();
  await panel.getByRole('button',{name:'Save a show setup'}).click();
  const editor=page.getByRole('dialog',{name:'Save a show setup'});
  await editor.getByLabel('Show name').fill(setup.name);
  await editor.getByLabel('OBS profile').selectOption('Broadcast');
  await editor.getByRole('button',{name:'Save setup',exact:true}).click();
  await expect(panel.getByLabel('Saved show')).toHaveValue(setup.id);
  blocked=true;
  await panel.getByRole('button',{name:'Review and switch'}).click();
  const review=page.getByRole('dialog',{name:'Review show switch'});
  await expect(review.getByText('Stop active broadcasts before switching setups.')).toBeVisible();
  await expect(review.getByRole('button',{name:'Apply setup',exact:true})).toBeDisabled();
  blocked=false;
  await review.getByRole('button',{name:'Check again'}).click();
  await review.getByRole('button',{name:'Apply setup',exact:true}).click();
  await expect(panel.getByText('Interview night',{exact:true})).toBeVisible();
  await panel.getByText('Rehearsal checklist',{exact:false}).click();
  const check=panel.getByLabel('Listen to the microphone, scene audio and an alert');
  await check.click();
  await expect(check).toBeChecked();
  await expect(panel.getByText('1 of 1 checked')).toBeVisible();
  await panel.getByRole('button',{name:'Restore previous setup',exact:true}).click();
  const rollback=page.getByRole('dialog',{name:'Restore previous setup'});
  await rollback.getByRole('button',{name:'Restore setup',exact:true}).click();
  await expect(panel.getByRole('status')).toContainText('Previous show setup restored.');
});

test('a host shares one guest script and manages a scoped producer invitation',async({page})=>{
  await mockHeart(page);
  const cue={id:'cue',title:'Opening',notes:'Private reminder',script:'Welcome to the live show.',scene:null,seconds:null};
  const plan={id:'plan',title:'Broadcast',cues:[cue]};
  const guest={id:'guest',name:'Alice',scripts:{} as Record<string,string>,shared:false,general_script:false};
  const links:{id:string;name:string;scope:string;expires:number;connected:boolean;joined:boolean;url:string}[]=[];
  const desk={plan:'plan',cue:'cue',active:false,running_with_scenes:false,guests:[guest],tunnel:'off',
    public_address:'https://guests.example',connection_note:null,guest_port:8773,links,media:[],requests:[],program:null,scenes:[]};
  await page.route(HEART+'/api/cue-cards',route=>route.fulfill({json:{
    revision:0,plans:[plan],run:null,questions:[],obs:{connected:false,scenes:[]},moderator_pins:false,
    server_time:new Date().toISOString(),
  }}));
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/episode-producer'),route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(path.endsWith('/invites')){
      expect(req.postDataJSON()).toEqual({plan:'plan',name:'Ada',scope:'operate',hours:4});
      links.push({id:'one',name:'Ada',scope:'operate',expires:Date.now()/1000+14400,connected:false,joined:false,
        url:'https://guests.example/producer/#fixture'});
    }else if(path.endsWith('/invites/one')){
      links.length=0;
      return route.fulfill({headers:cors,json:{revoked:true}});
    }else if(path.endsWith('/script')){
      expect(req.postDataJSON()).toEqual({plan:'plan',cue:'cue',guest:'guest',text:'Alice’s opening'});
      guest.scripts.cue='Alice’s opening';
    }else if(path.endsWith('/sharing')){
      expect(req.postDataJSON()).toEqual({plan:'plan',guest:'guest',share:true,general_script:false});
      guest.shared=true;
    }
    return route.fulfill({headers:cors,json:desk});
  });
  await page.goto(prefix+'/cue-cards/');
  const panel=page.locator('#backstage-producer');
  await panel.locator(':scope > summary').click();
  await panel.getByLabel('Producer’s name').fill('Ada');
  await panel.getByLabel('Access',{exact:true}).selectOption('operate');
  await panel.getByRole('button',{name:'Create invitation'}).click();
  await expect(panel.getByLabel('Invitation for Ada')).toHaveValue('https://guests.example/producer/#fixture');
  await panel.getByRole('button',{name:'Revoke access'}).click();
  await expect(panel.getByLabel('Invitation for Ada')).toHaveCount(0);
  await panel.getByText('Share guest scripts',{exact:true}).click();
  await panel.getByLabel('Guest',{exact:true}).selectOption('guest');
  await panel.getByLabel('Alice’s lines for Opening').fill('Alice’s opening');
  await panel.getByRole('button',{name:'Save guest script'}).click();
  await expect(panel.getByRole('status')).toContainText('Guest script saved');
  await panel.getByRole('button',{name:'Share teleprompter'}).click();
  await expect(panel.getByRole('button',{name:'Stop sharing'})).toBeVisible();
});

test('a remote producer can follow the cue and stage a slide, then loses access after revocation',async({page})=>{
  const origin='https://producer.test';
  const code='a'.repeat(32),ticket='b'.repeat(32);
  const fixture=resolve(__dirname,'../../../core/mymio_heart/guest_assets');
  const desk={show:'Broadcast',producer:'Ada',can_operate:true,can_move:true,active:true,revision:1,cue:'opening',title:'Opening',
    number:1,total:2,lines:['Welcome to the live show.'],guests:[{name:'Alice',ready:true,connected:true}],media:[{id:'slide',label:'Slides'}]};
  let staged=false,revoked=false;
  await page.route(url=>url.origin===origin,route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(path==='/producer/')return route.fulfill({path:resolve(fixture,'episode-producer.html')});
    if(path==='/producer/episode-producer.css')return route.fulfill({path:resolve(fixture,'episode-producer.css')});
    if(path==='/producer/episode-producer.js')return route.fulfill({path:resolve(fixture,'episode-producer.js')});
    if(path.endsWith('/join')){
      expect(req.headers()['x-producer-ticket']).toBe(code);
      return route.fulfill({json:{...desk,ticket}});
    }
    if(!path.startsWith('/producer-api/'))return route.fulfill({status:404});
    expect(req.headers()['x-producer-ticket']).toBe(ticket);
    if(revoked)return route.fulfill({status:404,json:{detail:'This producer link has expired or was revoked.'}});
    if(path.endsWith('/cue')){
      expect(req.postDataJSON()).toEqual({action:'next',revision:1});
      Object.assign(desk,{title:'Interview',lines:['Over to Alice.'],number:2,cue:'interview',revision:2});
    }
    if(path.endsWith('/media')){
      expect(req.postDataJSON()).toEqual({item:'slide'});
      staged=true;
      return route.fulfill({json:{queued:true}});
    }
    return route.fulfill({json:desk});
  });
  await page.goto(origin+'/producer/#'+code);
  await page.getByRole('button',{name:'Open producer desk'}).click();
  await expect(page.getByLabel('Shared show script')).toContainText('Welcome to the live show.');
  await page.getByRole('button',{name:'Next cue'}).click();
  await expect(page.getByRole('heading',{name:'Interview'})).toBeVisible();
  await expect(page.getByLabel('Shared show script')).toContainText('Over to Alice.');
  await page.getByRole('button',{name:'Stage Slides'}).click();
  await expect(page.locator('#action-note')).toContainText('Media cue staged');
  expect(staged).toBe(true);
  revoked=true;
  await expect(page.getByRole('alert')).toContainText('revoked');
  await expect(page.getByLabel('Shared show script')).toHaveText('');
});

async function emptyCueDeck(page:Parameters<typeof mockHeart>[0]){
  await mockHeart(page);
  await page.route(HEART+'/api/cue-cards',route=>route.fulfill({json:{
    revision:0,plans:[],run:null,questions:[],obs:{connected:true,scenes:['Desk','Replay']},moderator_pins:false,
    server_time:new Date().toISOString(),
  }}));
}

test('scene kits preview before adding OBS scenes and require explicit undo',async({page})=>{
  await emptyCueDeck(page);
  const scene={name:'Tournament · Gameplay',orientation:'landscape',role:'gameplay',width:1920,height:1080,camera_box:[.7,.7,.25,.25]};
  const saved={id:'kit-id',title:'Tournament',collection:'Current',scenes:[scene],pairs:[]};
  let adds=0,removes=0;
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/scene-kits'),async route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(path.endsWith('/art'))return route.fulfill({contentType:'text/html',body:'<p>Kit preview</p>'});
    if(path.endsWith('/preview')){
      expect(req.postDataJSON()).toMatchObject({title:'Tournament',camera:'Webcam'});
      return route.fulfill({headers:cors,json:{preview_id:'kit-preview',collection:'Current',scenes:[scene]}});
    }
    if(path.endsWith('/stage')){
      adds++;
      expect(req.postDataJSON()).toMatchObject({preview_id:'kit-preview'});
      return route.fulfill({headers:cors,json:saved});
    }
    if(req.method()==='DELETE'){
      removes++;
      return route.fulfill({headers:cors,json:{removed:'kit-id'}});
    }
    return route.fulfill({headers:cors,json:{connected:true,collection:'Current',program:'Desk',
      sources:[{name:'Webcam',kind:'dshow_input'}],portraits:[],installed:[]}});
  });
  await page.goto(prefix+'/cue-cards/#scene-kits');
  const panel=page.locator('#scene-kits');
  await panel.getByLabel('Kit name').fill('Tournament');
  await panel.getByLabel('Camera source').selectOption('Webcam');
  await panel.getByRole('button',{name:'Preview scene kit'}).click();
  await expect(panel.getByRole('heading',{name:'Preview in Current'})).toBeVisible();
  expect(adds).toBe(0);
  await panel.getByRole('button',{name:'Stage 1 scenes in OBS'}).click();
  await expect(panel.getByRole('status')).toContainText('ready in Current');
  await panel.getByText('Tournament · 1 scenes',{exact:true}).click();
  await panel.getByRole('button',{name:'Undo this kit'}).click();
  expect(removes).toBe(0);
  await panel.getByRole('button',{name:'Remove staged scenes'}).click();
  await expect(panel.getByRole('status')).toContainText('removed from OBS');
  expect(adds).toBe(1);
  expect(removes).toBe(1);
});

test('instant replay stages a private trimmed selection before taking an overlay',async({page})=>{
  await emptyCueDeck(page);
  let state={queue:[{id:'clip',name:'Replay fixture',duration:30,preview:'/media/demo.mp4'}],
    connected:true,program:'Desk',scenes:['Desk','Replay'],capturing:false,message:null as string|null,
    active:null as {id:string;scene:string;overlay:boolean;duration_ms:number;cursor_ms:number;volume:number}|null,
    prepared:{} as Record<string,{start_ms:number;end_ms:number;preview:string}>};
  let takes=0;
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/replay'),route=>{
    const req=route.request(),path=new URL(req.url()).pathname;
    if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(path.endsWith('/prepare')){
      expect(req.postDataJSON()).toMatchObject({id:'clip',start_ms:4000,end_ms:12000});
      state={...state,prepared:{clip:{start_ms:4000,end_ms:12000,preview:'/media/selection.mp4'}}};
    }else if(path.endsWith('/take')){
      takes++;
      expect(req.postDataJSON()).toMatchObject({expected_program:'Desk',start_ms:4000,end_ms:12000,volume:0,speed:75});
      state={...state,active:{id:'clip',scene:'Desk',overlay:true,duration_ms:8000,cursor_ms:0,volume:0}};
    }else if(path.endsWith('/return')){
      state={...state,active:null};
    }
    return route.fulfill({headers:cors,json:state});
  });
  await page.goto(prefix+'/cue-cards/#instant-replay');
  const panel=page.locator('#instant-replay');
  await panel.getByRole('button',{name:/^Replay fixture/}).click();
  await panel.getByLabel('Start (seconds)').fill('4');
  await panel.getByLabel('End (seconds)').fill('12');
  await panel.getByLabel('Speed').selectOption('75');
  await expect(panel.getByRole('button',{name:'Take replay overlay live'})).toBeDisabled();
  await panel.getByRole('button',{name:'Prepare private preview'}).click();
  await expect(panel.getByLabel('Prepared replay selection')).toBeVisible();
  expect(takes).toBe(0);
  await panel.getByRole('button',{name:'Take replay overlay live'}).click();
  await expect(panel.getByRole('heading',{name:'On-air replay · Desk'})).toBeVisible();
  await panel.getByRole('button',{name:'Dismiss replay'}).click();
  await expect(panel.getByRole('heading',{name:'On-air replay · Desk'})).toBeHidden();
  expect(takes).toBe(1);
});

test('Show me checks OBS routing and opens the referenced production panel',async({page})=>{
  await mockHeart(page);
  await page.route(HEART+'/api/greenroom/checks',route=>route.fulfill({json:{
    connected:true,scene:'Gameplay',broadcasting:false,routing:{stream_track:1},checks:[],
    inputs:[{name:'Guest camera',active:true,muted:true,monitor:null,tracks:[1]}],
  }}));
  await page.route(api+'/portrait',route=>route.fulfill({json:{
    status:'disconnected',message:'Connect OBS to check the portrait canvas.',
    settings:{width:1080,height:1920,pairs:[]},landscape:null,landscape_scenes:[],
    portrait:null,portrait_scenes:[],streaming:null,recording:null,
  }}));
  await page.goto(prefix+'/streamer/?tab=dashboard');
  await page.getByRole('button',{name:'Show me',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Show me'});
  await dialog.getByRole('button',{name:/hear my guest/}).click();
  await expect(dialog.getByText('Guest camera')).toBeVisible();
  await expect(dialog.getByText(/Muted in OBS/)).toBeVisible();
  await dialog.getByRole('button',{name:'How do I check the portrait feed?'}).click();
  await dialog.getByRole('link',{name:'Open Portrait production'}).click();
  await expect(page.locator('#portrait-production')).toHaveAttribute('open','');
  await expect(page.locator('#portrait-production').getByText('Connect OBS to check the portrait canvas.')).toBeVisible();
});

test('OBS source editing keeps drafts private and confirms shared changes',async({page})=>{
  await mockHeart(page);
  const source={id:5,name:'Guest camera',kind:'dshow_input',enabled:true,locked:false,group:false,geometry:{
    x:10,y:20,width:640,height:360,crop_left:0,crop_right:0,crop_top:0,crop_bottom:0,source_width:1920,source_height:1080,
  }};
  let active=false,filter=true;
  const writes:string[]=[];
  const obs=()=>({connected:true,collection:'Show',scenes:['Program','Rehearsal'],program:'Program',preview:'Rehearsal',scene:'Rehearsal',
    revision:'a'.repeat(32),streaming:false,recording:false,other_output:false,canvas:{width:1920,height:1080},items:[source],
    inputs:[{name:'Guest camera',kind:'dshow_input'}],addable:[],performance:{fps:60,cpu:filter?10:8,render_ms:1.1,skipped_frames:0,missed_frames:0},
    virtual_camera:{active,controls:true,supported:true},spout:true});
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/sources'),route=>{
    const request=route.request(),endpoint=new URL(request.url()).pathname.split('/').at(-1);
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(endpoint==='preview')return route.fulfill({contentType:'image/png',body:Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgAB5SfeksiQAAAASUVORK5CYII=','base64')});
    if(endpoint==='check')return route.fulfill({headers:cors,json:{item:source,active:false,showing:true,filters:[{name:'Noise gate',enabled:filter}]}});
    if(request.method()==='POST'){
      writes.push(endpoint??'');
      expect(request.headers()['x-mymio-production-tools']).toBe('1');
      if(endpoint==='layout'){
        expect(request.postDataJSON()).toMatchObject({scene:'Rehearsal',revision:'a'.repeat(32),item:5,x:11,crop_left:9});
        source.geometry.x=11;source.geometry.crop_left=9;
      }else if(endpoint==='filter'){
        expect(request.postDataJSON()).toMatchObject({item:5,name:'Noise gate',expected:true,enabled:false,confirm_shared:true});
        filter=false;
        return route.fulfill({headers:cors,json:{enabled:false}});
      }else if(endpoint==='virtual-camera'){
        expect(request.postDataJSON()).toEqual({expected:false,active:true,confirm:true});
        active=true;
        return route.fulfill({headers:cors,json:{active}});
      }
    }
    return route.fulfill({headers:cors,json:obs()});
  });
  await page.goto(prefix+'/streamer/?tab=dashboard#production-sources');
  const panel=page.locator('#production-sources');
  await expect(panel).toHaveAttribute('open','');
  await panel.getByRole('button',{name:'Select and position Guest camera'}).press('ArrowRight');
  await panel.getByText('Crop source',{exact:true}).click();
  await panel.getByLabel('Crop left').fill('9');
  expect(writes).toEqual([]);
  await panel.getByRole('button',{name:'Apply source layout'}).click();
  await expect(panel.getByText('Updated the placement of Guest camera in OBS.')).toBeVisible();
  await panel.getByRole('button',{name:'Source checks',exact:true}).click();
  await panel.getByRole('button',{name:'Keep current figures as baseline'}).click();
  await panel.getByRole('button',{name:'Check source',exact:true}).click();
  await panel.getByRole('button',{name:'Bypass Noise gate'}).click();
  expect(writes).toEqual(['layout']);
  await panel.getByRole('button',{name:'Bypass Noise gate'}).last().click();
  await expect(panel.getByText('Noise gate bypassed in OBS.')).toBeVisible();
  await panel.getByRole('button',{name:'Refresh OBS sources'}).click();
  await expect(panel.getByText('8.0%',{exact:true})).toBeVisible();
  await expect(panel.getByText('Baseline 10.0%',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:'Virtual camera',exact:true}).click();
  await expect(panel.getByText(/OBS reports a Spout2 input type/)).toBeVisible();
  await panel.getByRole('button',{name:'Start virtual camera',exact:true}).click();
  expect(writes).toEqual(['layout','filter']);
  await panel.getByRole('button',{name:'Start OBS Virtual Camera',exact:true}).click();
  await expect(panel.getByText('Virtual camera · Running')).toBeVisible();
  expect(writes).toEqual(['layout','filter','virtual-camera']);
});

test('a show pack preview stays private until the operator imports a copy',async({page})=>{
  await mockHeart(page);
  let imports=0;
  const file={name:'bumper.mp3',bytes:1024};
  const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'X-Mymio-Production-Tools',
    'Access-Control-Allow-Methods':'GET, POST, OPTIONS'};
  await page.route(HEART+'/api/cue-cards',route=>route.fulfill({json:{
    revision:0,plans:[],run:null,questions:[],obs:{connected:true,scenes:['New camera']},moderator_pins:false,server_time:new Date().toISOString(),
  }}));
  await page.route(api+'/packs/options',route=>route.fulfill({json:{plans:[],styles:[],scenes:['New camera'],imports:{}}}));
  await page.route(api+'/packs/review',route=>route.request().method()==='OPTIONS'?route.fulfill({status:204,headers:cors}):route.fulfill({headers:cors,json:{
    title:'Show away from home',scenes:['Original camera'],style:false,buttons:0,skipped_buttons:[],files:[file],
  }}));
  await page.route(api+'/packs/import',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    imports++;
    expect(route.request().headers()['x-mymio-production-tools']).toBe('1');
    expect(route.request().postData()).toContain('"Original camera":"New camera"');
    return route.fulfill({headers:cors,json:{id:'a'.repeat(32),title:'Show away from home',files:[file],skipped_buttons:0}});
  });
  await page.goto(prefix+'/cue-cards/#show-packs');
  const showPacks=page.locator('#show-packs');
  await expect(showPacks).toHaveAttribute('open','');
  await showPacks.getByLabel('Choose a show pack').setInputFiles({
    name:'show.zip',mimeType:'application/zip',buffer:Buffer.from('show pack fixture'),
  });
  await expect(showPacks.getByLabel('Imported show name')).toHaveValue('Show away from home');
  expect(imports).toBe(0);
  await showPacks.getByLabel('Original camera').selectOption('New camera');
  await showPacks.getByRole('button',{name:'Import a copy'}).click();
  await expect(showPacks.getByRole('status')).toContainText('Imported Show away from home');
  await expect(showPacks.getByRole('link',{name:'bumper.mp3'})).toBeVisible();
  expect(imports).toBe(1);
});
