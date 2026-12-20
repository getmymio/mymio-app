import {test,expect} from '@playwright/test';
import {checkpoint,HEART,mockHeart,reference} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {mockSeekableStudioAudio} from './studio-media-fixture';

const livePrefix=process.env.MYMIO_LIVE_TEST_PREFIX??'';

const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type','Access-Control-Allow-Methods':'GET,OPTIONS'};

test('recap seeks the finished recording and saves a follow-up for a timeline event',async({page})=>{
  await mockHeart(page);
  const show={id:'a'.repeat(32),title:'Community night',started_at:'2026-12-11T18:00:00Z',ended_at:'2026-12-11T18:01:00Z'};
  const id='b'.repeat(32),media=`/api/studio/video/sources/${id}/media`;
  const item='c'.repeat(32),moment='highlight:outro';
  const checklist:{id:string;title:string;event_id:string;done:boolean}[]=[];
  await mockSeekableStudioAudio(page,media,10);
  await page.route(url=>url.origin===HEART&&url.pathname.startsWith('/api/production/show-recap'),route=>{
    const request=route.request(),path=new URL(request.url()).pathname;
    const cors={...headers,'Access-Control-Allow-Headers':'Content-Type, X-Mymio-Production-Tools',
      'Access-Control-Allow-Methods':'GET, POST, PATCH, OPTIONS'};
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});
    if(path.endsWith('/checklist')){
      expect(request.postDataJSON()).toEqual({title:'Review Good outro',event_id:moment});
      checklist.push({id:item,title:'Review Good outro',event_id:moment,done:false});
      return route.fulfill({headers:cors,json:{checklist}});
    }
    if(path.endsWith('/checklist/'+item)){
      expect(request.postDataJSON()).toEqual({done:true});
      checklist[0].done=true;
      return route.fulfill({headers:cors,json:{checklist}});
    }
    if(path.endsWith('/show-recap'))return route.fulfill({headers:cors,json:{active:null,shows:[show]}});
    return route.fulfill({headers:cors,json:{show,recordings:[{id,name:'OBS program',duration:10,media_url:media}],matched_source:null,
      events:[{id:moment,kind:'highlight',title:'Good outro',description:'',show_seconds:5,recordings:{[id]:6.25}}],
      metrics:{chat_messages:5,tips:1,polls:null,output_changes:null,sampled_dropped_frames:null},checklist}});
  });
  await page.goto(livePrefix+'/streamer/#show-recap');
  const recap=page.locator('#show-recap');
  await expect(recap).toHaveAttribute('open','');
  await expect(recap.getByLabel('Show',{exact:true})).toHaveValue(show.id);
  await expect(recap.getByLabel('Observed show activity')).toContainText('Unavailable');
  await recap.locator('.show-recap-event').filter({hasText:'Good outro'}).click();
  await expect.poll(async()=>recap.locator('video').evaluate(node=>(node as HTMLVideoElement).currentTime)).toBeCloseTo(6.25,1);
  await expect(recap.getByRole('link',{name:'Open moment in Studio'})).toHaveAttribute('href',
    '/studio/editor/?tool=video&recording='+id+'&at=6.25');
  await recap.getByRole('button',{name:'Add follow-up for Good outro'}).click();
  const task=recap.getByRole('checkbox',{name:'Review Good outro'});
  await task.check();
  await expect(task).toBeChecked();
  await expect(recap.getByRole('heading',{name:'Follow-up 1 of 1 done'})).toBeVisible();
});

test('reports a cold Fish voice memory problem and can check it again',async({page})=>{
  const heart=await mockHeart(page,{interfaceMode:'simple'});
  const voice={id:'fish-alt',name:'Fish reader',checkpoint_id:'fish-drama3',reference_id:reference.id,speed:1};
  heart.profiles.push(voice);
  let lowMemory=true;
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers,json:[
    checkpoint,{...checkpoint,id:'fish-drama3',name:'Fish Audio Drama 3'},
  ]}));
  await page.route(`${HEART}/api/live/voice-readiness`,route=>route.fulfill({headers,json:{
    default_profile_id:voice.id,profile_ids:[voice.id],warnings:[],issues:lowMemory?[{
      code:'insufficient_voice_memory',message:'Fish Audio Drama 3 needs about 6 GB of free system memory to start.',
    }]:[],
  }}));
  await page.goto(livePrefix+'/streamer/');
  const readiness=page.locator('.sd-readiness');
  await expect(readiness).toContainText('needs about 6 GB of free system memory');
  lowMemory=false;
  await readiness.getByRole('button',{name:'Check memory again'}).click();
  await expect(readiness).toContainText('The saved voice files are available.');
  await expect(readiness.getByRole('button',{name:'Check memory again'})).toHaveCount(0);
});

test('an empty dashboard rehearses privately and gives an incoming alert priority on return',async({page})=>{
  const sandbox=await mockSpeechSandbox(page,{interfaceMode:'simple'});
  let held=0;
  await page.route(HEART+'/api/live/queue?view=summary',route=>route.fulfill({headers,json:{settings:{paused:false},active:null,counts:{held,queued:0,reviewing:0,delivered:0,failed:0,rejected:0,delivering:0}}}));
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/');
  const summary=page.getByRole('region',{name:'Live delivery status'});
  const rehearse=summary.getByRole('link',{name:'Try a private donation'});
  await expect(rehearse).toHaveAttribute('href',/\/sandbox\/\?tab=donation$/);
  await expect(summary).toContainText('preview it on this computer');
  await rehearse.click();
  await expect(page).toHaveURL(livePrefix+'/sandbox/?tab=donation');
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('A private first donation.');
  await page.getByRole('button',{name:'Test donation',exact:true}).click();
  await page.getByRole('button',{name:'Generate speech',exact:true}).click();
  const playback=page.getByRole('region',{name:'Private speech playback'});
  const address=HEART+'/api/audio/sandbox-audio.wav';
  const audio=playback.locator('.voice-preview-player audio');
  await expect(audio).toHaveAttribute('src',address);
  expect(await audio.evaluate((element:HTMLAudioElement)=>element.paused)).toBe(true);
  const wav=page.waitForResponse(response=>response.url()===address);
  await playback.getByRole('button',{name:'Play preview',exact:true}).click();
  expect((await wav).ok()).toBe(true);
  await expect(playback.getByRole('alert')).toHaveCount(0);
  expect(sandbox.requests.map(request=>request.path)).toEqual(['/api/sandbox/prepare','/api/sandbox/render']);

  held=1;
  await page.goBack();
  await expect(summary.getByRole('heading')).toHaveText('1 alert needs your approval');
  await expect(rehearse).toHaveCount(0);
  expect(sandbox.liveRequests).toEqual([]);
});

test('can recover unavailable queue settings inside the open dialog',async({page})=>{
  const heart=await mockLiveExtras(page);
  let failed=true;
  await page.route(HEART+'/api/live/queue?view=operator',route=>failed?route.fulfill({status:503,headers,json:{detail:'Queue service unavailable.'}}):route.fallback());
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=queue#alert-queue-settings');
  const dialog=page.getByRole('dialog',{name:'Queue settings'});
  await expect(dialog.getByRole('alert')).toContainText('Queue service unavailable');
  failed=false;
  await dialog.getByRole('button',{name:'Retry queue settings'}).click();
  await expect(dialog.getByLabel('Review mode')).toHaveValue('manual');
  expect(heart.requests).toEqual([]);
});

test('review decisions report errors at the alert and move keyboard focus to the next message',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto((process.env.MYMIO_LIVE_TEST_PREFIX??'')+'/streamer/?tab=queue');
  const queue=page.getByRole('region',{name:'Alert review queue'});
  const first=queue.getByRole('article',{name:'Alert from First viewer'});
  const next=queue.getByRole('article',{name:'Alert from Second viewer'});
  heart.control.approveError='The decision could not be saved. Please retry.';
  await first.getByRole('button',{name:'Approve alert'}).press('Enter');
  await expect(first.getByRole('alert')).toContainText('The decision could not be saved');
  heart.control.approveError='';
  await first.getByRole('button',{name:'Approve alert'}).press('Enter');
  await expect(next).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(next.getByRole('button',{name:'Approve alert'})).toBeFocused();
  await next.getByRole('button',{name:'Reject alert'}).press('Enter');
  await expect(queue.getByRole('heading',{name:'Nothing waiting for a human decision'})).toBeFocused();
  expect(heart.requests.map(item=>item.path)).toEqual(['/api/live/queue/held-1/approve','/api/live/queue/held-1/approve','/api/live/queue/held-2/reject']);
});

test('review separates alerts needing approval from checks in progress and identifies test donations',async({page})=>{
  const heart=await mockLiveExtras(page);
  Object.assign(heart.items[0],{is_test:true,currency:'PLN',amount:15});
  Object.assign(heart.items[1],{status:'reviewing',_analysis_pending:true,review_reason:'Waiting for text checks.'});
  await page.setViewportSize({width:390,height:844});
  await page.goto(livePrefix+'/streamer/?tab=queue');
  const queue=page.getByRole('region',{name:'Alert review queue'}),counts=queue.locator('.live-queue-counts');
  await expect(counts.getByText(/need approval/)).toHaveText('1need approval');
  await expect(counts.getByText(/being checked/)).toHaveText('1being checked');
  const testAlert=queue.getByRole('article',{name:'Alert from First viewer'}),checking=queue.getByRole('article',{name:'Alert from Second viewer'});
  await expect(testAlert).toContainText('Test alert');
  await expect(testAlert).toContainText('PLN');
  await expect(testAlert.getByRole('button',{name:'Approve alert'})).toBeEnabled();
  await expect(checking.getByRole('button',{name:'Approve alert'})).toBeDisabled();
  await expect(checking).toContainText('once the check finishes');
  await queue.getByLabel('Queue view').selectOption('audio');
  await expect(queue.getByRole('heading',{name:'Voice errors',exact:true})).toBeVisible();
  await expect(queue.getByRole('heading',{name:'No recent voice errors'})).toBeVisible();
  expect(heart.requests).toEqual([]);
});

test('exposes held alerts and setup shortcuts on the dashboard with focused navigation and browser Back',async({page})=>{
  const heart=await mockLiveExtras(page);
  await page.goto(livePrefix+'/streamer/');
  const delivery=page.getByRole('region',{name:'Live delivery status',exact:true});
  await expect(delivery.getByRole('heading',{name:'2 alerts need your approval',exact:true})).toBeVisible();
  await expect(delivery).toContainText('Held alerts stay private until you approve them.');
  const setup=page.getByRole('navigation',{name:'Stream setup shortcuts',exact:true});
  await expect(setup).toContainText('No donation provider connected');
  await expect(setup).toContainText('Design and copy your Browser Source');
  await delivery.getByRole('button',{name:'Open review queue',exact:true}).click();
  await expect(page.getByRole('region',{name:'Alert review queue',exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:'Review queue',exact:true})).toBeFocused();
  await page.goBack();
  await expect(page.getByRole('tab',{name:'Dashboard',exact:true})).toHaveAttribute('aria-selected','true');
  await setup.getByRole('button',{name:/Connect donations/}).click();
  await expect(page.getByRole('heading',{name:'Connections',exact:true})).toBeFocused();
  await page.goBack();
  await expect(delivery).toBeVisible();
  const newGoal=page.getByRole('button',{name:'New goal',exact:true});
  await newGoal.click();
  await expect(page.getByRole('form',{name:'Create streaming goal',exact:true}).getByRole('textbox',{name:'Goal name',exact:true})).toBeFocused();
  await page.getByRole('button',{name:'Close goal editor',exact:true}).click();
  await expect(newGoal).toBeFocused();
  await page.getByRole('button',{name:'Set up test alert',exact:true}).click();
  await expect(page.locator('.sd-sandbox')).toHaveAttribute('open','');
  await expect(page.getByRole('textbox',{name:'From',exact:true})).toBeFocused();
  expect(heart.requests).toEqual([]);
});

test('returning from review keeps the dashboard test open without resending it',async({page})=>{
  const heart=await mockLiveExtras(page,{interfaceMode:'simple'});
  const sent:unknown[]=[];
  await page.route(HEART+'/api/donations',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({
      status:204,headers:{...headers,'Access-Control-Allow-Methods':'GET,POST,OPTIONS'},
    });
    if(route.request().method()!=='POST')return route.fallback();
    const body=route.request().postDataJSON();
    sent.push(body);
    const item={...heart.items[0],...body,id:'obs-test',status:'held'};
    heart.items.push(item);
    return route.fulfill({status:202,headers,json:item});
  });

  await page.goto(livePrefix+'/streamer/');
  const form=page.locator('.sd-sandbox');
  await page.getByRole('button',{name:'Set up test alert',exact:true}).click();
  await form.getByLabel('From',{exact:true}).fill('OBS rehearsal');
  await form.getByRole('textbox',{name:'Donation message'}).fill('Check this message after approval.');
  await form.getByRole('button',{name:'Trigger test alert'}).click();
  const feedback=form.locator('#streamer-test-feedback');
  await expect(feedback).toContainText('Your test is waiting for approval.');
  await feedback.getByRole('button',{name:'Open review queue'}).click();
  const alert=page.getByRole('article',{name:'Alert from OBS rehearsal'});
  await expect(alert).toContainText('Test alert');
  await alert.getByRole('button',{name:'Approve alert'}).click();
  await expect(alert).toHaveCount(0);

  await page.goBack();
  await expect(form).toHaveAttribute('open','');
  await expect(feedback).toBeVisible();
  await expect(form.getByRole('textbox',{name:'Donation message'})).toHaveValue('Check this message after approval.');
  await form.locator('summary').first().click();
  await page.getByRole('tab',{name:'Review queue'}).click();
  await page.goBack();
  await expect(form).not.toHaveAttribute('open','');
  expect(sent).toEqual([expect.objectContaining({is_test:true,text:'Check this message after approval.'})]);
  expect(heart.requests.map(request=>request.path)).toEqual(['/api/live/queue/obs-test/approve']);
});

test('distinguishes preparing, paused, cooldown and failed queue refresh without discarding loaded counts',async({page})=>{
  const heart=await mockLiveExtras(page),item=heart.items[0];
  await page.setViewportSize({width:1440,height:900});
  item.status='delivering';item.delivery_phase='preparing';
  let failed=false;
  await page.route(`${HEART}/api/live/queue?view=summary`,route=>route.fulfill({headers,status:failed?503:200,json:failed?{detail:'Temporary outage.'}:{settings:heart.settings,items:heart.items,active:{...item,preparation_started_at:new Date(Date.now()-5000).toISOString()},message:'Alerts queued while speech prepares.',voice_failure_count:2,counts:{reviewing:0,held:1,queued:3,delivering:1,rejected:0,delivered:0,failed:0},classifier:heart.classifier}}));
  await page.goto(livePrefix+'/streamer/');
  const delivery=page.getByRole('region',{name:'Live delivery status',exact:true});
  const refresh=page.locator('.sd-toolbar').getByRole('button',{name:'Refresh',exact:true});
  await expect(delivery.getByRole('heading')).toHaveText('Preparing alert speech');
  await expect(delivery).toContainText('The overlay appears when speech is ready.');
  await expect(delivery).toContainText(/\d+s elapsed/);
  await expect(delivery).toContainText('Alerts queued while speech prepares.');
  await expect(delivery.getByRole('link',{name:'View recent voice errors (2)'})).toBeVisible();
  const counts=await delivery.locator('dl').boundingBox(),review=await delivery.getByRole('button',{name:'Open review queue',exact:true}).boundingBox();
  expect(counts!.x+counts!.width).toBeLessThan(review!.x);
  expect(Math.abs(counts!.y+counts!.height/2-review!.y-review!.height/2)).toBeLessThan(2);
  heart.settings.paused=true;await refresh.click();
  await expect(delivery.getByRole('heading')).toHaveText('Alert delivery is paused');
  heart.settings.paused=false;item.delivery_phase='cooldown';await refresh.click();
  await expect(delivery.getByRole('heading')).toHaveText('Waiting between alerts');
  failed=true;await refresh.click();
  await expect(delivery.getByRole('heading')).toHaveText('Queue status unavailable');
  await expect(delivery).toContainText('Last loaded queue counts are shown.');
  await expect(delivery.locator('dl>div').filter({hasText:'Needs approval'}).locator('dd')).toHaveText('1');
  await expect(delivery.locator('dl>div').filter({hasText:'Queued for delivery'}).locator('dd')).toHaveText('3');
  await expect(delivery.getByRole('button',{name:'Open review queue',exact:true})).toBeEnabled();
  expect(heart.requests).toEqual([]);
});

test('keeps all Streamer sections visible on tablet and does not flood history during arrow navigation',async({page})=>{
  const heart=await mockLiveExtras(page);
  for(const width of [768,1024]){
    await page.setViewportSize({width,height:982});await page.goto(livePrefix+'/streamer/');
    const navigation=page.getByRole('tablist',{name:'Streamer sections',exact:true});
    await expect(navigation.getByRole('tab',{name:'Dashboard',exact:true})).toBeEnabled();
    await navigation.scrollIntoViewIfNeeded();
    await expect(navigation.getByRole('tab')).toHaveText(['Dashboard','Review queue','Stream tools',...(livePrefix?['Facecast']:[]),'Connections','Voice Rules','Chat persona','Donation analysis','Moderation','Overlay & OBS']);
    for(const tab of await navigation.getByRole('tab').all())await expect(tab).toBeInViewport({ratio:1});
    expect(await navigation.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  }
  await page.getByRole('tab',{name:'Overlay & OBS',exact:true}).click();
  await page.getByRole('tab',{name:'Moderation',exact:true}).click();
  await page.getByRole('tab',{name:'Moderation',exact:true}).press('End');
  await expect(page.getByRole('tab',{name:'Overlay & OBS',exact:true})).toBeFocused();
  await page.goBack();
  await expect(page.getByRole('tab',{name:'Overlay & OBS',exact:true})).toHaveAttribute('aria-selected','true');
  expect(heart.requests).toEqual([]);
});
