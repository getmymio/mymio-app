import {test,expect} from '@playwright/test';
import {HEART,mockHeart,silentWav} from './heart-fixture';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {mockProcessingPresets} from './processing-presets-fixture';

const sound={id:'sound-one',name:'intro.wav',duration:1,audio_url:'/api/live/sounds/sound-one/audio'};
const goal={id:'goal-one',name:'New microphone',currency:'GBP',target_amount:100,current_amount:25,created_at:'2026-11-15T00:00:00Z',active:true,include_test:false};

test('plays the saved donation sound before speech and keeps the overlay visible',async({page})=>{
  const heart=await mockHeart(page);await page.addInitScript(()=>{
    (window as any).__played=[];
    HTMLMediaElement.prototype.play=function(){(window as any).__player=this;(window as any).__played.push(this.src);return Promise.resolve();};
    AudioContext.prototype.resume=function(){return Promise.resolve();};
  });
  await page.goto('/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  const donation={id:'d1',user:'Nova',amount:15,currency:'GBP',text:'Hello!',profile_id:null,created_at:new Date().toISOString(),kind:'donation',alert_sound:sound};
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation}));
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation_audio',id:'d1',audio_url:'/api/audio/speech-test.wav',duration:1}));
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(1);
  expect(await page.evaluate(()=>(window as any).__played[0])).toContain(sound.audio_url);
  await expect(page.locator('.overlay-message')).toContainText('Hello!');
  await page.evaluate(()=>(window as any).__player.dispatchEvent(new Event('ended')));
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(2);
  expect(await page.evaluate(()=>(window as any).__played[1])).toContain('/api/audio/speech-test.wav');
  await expect(page.locator('.overlay-message')).toContainText('Hello!');
});

test('goal browser source starts with the saved goal and updates from events',async({page})=>{
  const heart=await mockHeart(page);heart.goals.push(goal);
  await page.goto('/overlay/?widget=goal&id=goal-one');
  await expect(page.getByText('New microphone')).toBeVisible();
  await expect(page.getByRole('progressbar',{name:'New microphone progress'})).toHaveAttribute('aria-valuenow','25');
  await expect.poll(()=>heart.sockets.length).toBeGreaterThan(0);
  heart.sockets.at(-1)!.send(JSON.stringify({type:'widget',value:{goal:{...goal,current_amount:75}}}));
  await expect(page.getByRole('progressbar',{name:'New microphone progress'})).toHaveAttribute('aria-valuenow','75');
  expect(await page.locator('body').evaluate(element=>getComputedStyle(element).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
});

test('offers goal and other OBS sources on the dashboard',async({page})=>{
  const heart=await mockHeart(page);heart.goals.push(goal);await page.goto('/streamer/');
  const card=page.getByRole('article',{name:'Goal New microphone'});await expect(card).toBeVisible();
  await card.getByText('OBS goal overlay').click();
  await expect(card.getByLabel('Browser source for New microphone')).toHaveValue(`${HEART}/overlay/?widget=goal&id=goal-one`);
  const widgets=page.getByRole('region',{name:'OBS stream widgets'});
  await widgets.getByText('Contribution total',{exact:true}).click();
  await widgets.getByLabel('Contribution total currency').selectOption('PLN');
  await expect(widgets.getByLabel('Contribution total browser source')).toHaveValue(`${HEART}/overlay/?widget=total&currency=PLN`);
});

test('allows overlay-only amount rules and validates an uploaded alert sound',async({page})=>{
  const heart=await mockHeart(page);let uploads=0;
  await page.route(`${HEART}/api/live/sounds`,async route=>{
    if(route.request().method()==='POST'){uploads++;await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:sound});}
    else await route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:uploads?[sound]:[]});
  });
  await page.goto('/streamer/?tab=voices');
  await page.getByRole('button',{name:'Upload WAV sound'}).click();
  await page.locator('.alert-sounds input[type=file]').setInputFiles({name:'intro.wav',mimeType:'audio/wav',buffer:silentWav()});
  await expect(page.getByLabel('Default alert sound')).toHaveValue('sound-one');
  await page.getByRole('button',{name:'Add rule',exact:true}).click();
  const rule=page.getByRole('group',{name:'Voice rule 1'});
  await expect(rule.getByLabel('Voice',{exact:true})).toHaveValue('');
  await rule.getByLabel('Alert sound for rule 1').selectOption('sound-one');
  await rule.getByLabel('Display time for rule 1').fill('15');
  await rule.getByLabel('Gap after rule 1').fill('3');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(item=>item.path==='/api/live/settings').length).toBe(1);
  const body=heart.requests.find(item=>item.path==='/api/live/settings')!.body as any;
  expect(body.rules[0]).toMatchObject({profile_id:null,sound_id:'sound-one',sound_mode:'custom',display_seconds:15,cooldown_seconds:3});
});

test('skips a broken intro and still plays the donation voice',async({page})=>{
  const heart=await mockHeart(page);await page.addInitScript(()=>{
    (window as any).__played=[];HTMLMediaElement.prototype.play=function(){(window as any).__player=this;(window as any).__played.push(this.src);return Promise.resolve();};
    AudioContext.prototype.resume=function(){return Promise.resolve();};
  });
  await page.goto('/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation:{id:'d2',user:'Nova',amount:2,text:'Hello!',profile_id:null,created_at:new Date().toISOString(),kind:'donation',alert_sound:sound}}));
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation_audio',id:'d2',audio_url:'/api/audio/speech-test.wav',duration:1}));
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(1);
  await page.evaluate(()=>(window as any).__player.dispatchEvent(new Event('error')));
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(2);
  expect(await page.evaluate(()=>(window as any).__played[1])).toContain('/api/audio/speech-test.wav');
});

test('HTML wrapper follows the donation-selected appearance by default',async({page,context})=>{
  await mockHeart(page);await page.goto('/streamer/?tab=overlay');
  const source=page.getByRole('region',{name:'OBS browser source'});
  await page.getByText('HTML file and embed code', {exact:true}).click();
  await expect(source.getByRole('checkbox',{name:'HTML wrapper follows saved donation amount rules'})).toBeChecked();
  const html=await source.getByRole('textbox',{name:'Overlay HTML CSS and JavaScript'}).inputValue();
  expect(html).toContain(`src="${HEART}/overlay/`);
  expect(html).not.toContain('mymio:overlay-design');
  const wrapper=await context.newPage(),heart=await mockHeart(wrapper);
  await wrapper.setContent(html.replace(`${HEART}/overlay/`,new URL('/overlay/',page.url()).href));
  const frame=wrapper.frameLocator('#mymio-overlay');await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation:{id:'chosen',user:'Nova',amount:10,text:'Hello',profile_id:null,created_at:new Date().toISOString(),appearance:{avatar:'owl',visualizer:'avatar',typography:'comic',accent:'#ef957f',width:720,align:'center',font_size:28,custom_assets:[]}}}));
  await expect(frame.locator('.obs-overlay')).toHaveAttribute('data-wrapper-design','false');
  await expect(frame.getByRole('img',{name:'Holographic Owl, idle'})).toBeVisible();
  await wrapper.close();
});

test('sandbox restores drafts containing overlay-only rules',async({page})=>{
  const heart=await mockSpeechSandbox(page);
  heart.config.defaults.filters.rules=[{min_amount:10,command:null,tier:null,profile_id:null,appearance_id:null,sound_mode:'none',display_seconds:12}];
  await page.goto('/sandbox/?tab=tts');
  await page.getByRole('textbox',{name:'Sandbox message'}).fill('Keep this draft');
  await page.reload();
  await expect(page.getByRole('textbox',{name:'Sandbox message'})).toHaveValue('Keep this draft');
  await expect(page.getByText('The saved test draft could not be read.',{exact:false})).toHaveCount(0);
});

test('an intro error and its late playback rejection cannot cancel the voice',async({page})=>{
  const heart=await mockHeart(page);await page.addInitScript(()=>{
    (window as any).__played=[];HTMLMediaElement.prototype.play=function(){(window as any).__player=this;(window as any).__played.push(this.src);if((window as any).__played.length===1)return new Promise<void>((_,reject)=>{(window as any).__rejectIntro=reject;});return Promise.resolve();};
    AudioContext.prototype.resume=function(){return Promise.resolve();};
  });
  await page.goto('/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation:{id:'d3',user:'Nova',amount:2,text:'Keep playing',profile_id:null,created_at:new Date().toISOString(),kind:'donation',alert_sound:sound}}));
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation_audio',id:'d3',audio_url:'/api/audio/speech-test.wav',duration:1}));
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(1);
  await page.evaluate(()=>{(window as any).__player.dispatchEvent(new Event('error'));(window as any).__rejectIntro(new Error('Intro failed'));});
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(2);
  await expect(page.locator('.overlay-message')).toContainText('Keep playing');
});

test('processing presets retain optional sounds and per-amount timing',async({page})=>{
  const fixture=await mockProcessingPresets(page);
  await page.route(`${HEART}/api/live/sounds`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[sound]}));
  await page.goto('/sandbox/?tab=tts');await page.getByRole('button',{name:'Presets',exact:true}).click();
  await page.getByRole('button',{name:'Save current settings as preset'}).click();
  const editor=page.getByRole('dialog',{name:'Save processing preset'});
  await editor.getByRole('textbox',{name:'Preset name'}).fill('Amount alerts');
  await editor.getByRole('combobox',{name:'Default donation sound'}).selectOption('sound-one');
  await editor.getByRole('button',{name:'Add voice rule'}).click();
  await editor.getByRole('combobox',{name:'Rule 1 voice'}).selectOption('');
  await editor.getByRole('combobox',{name:'Rule 1 alert sound'}).selectOption('__none__');
  await editor.getByRole('spinbutton',{name:'Rule 1 display time'}).fill('16');
  await editor.getByRole('spinbutton',{name:'Rule 1 gap after'}).fill('3');
  await editor.getByRole('button',{name:'Save preset',exact:true}).click();
  await expect(editor).not.toBeVisible();
  const preset=fixture.presets.find(item=>item.name==='Amount alerts')!;
  expect(preset.settings.filters).toMatchObject({alert_sound_id:'sound-one',rules:[{profile_id:null,sound_mode:'none',sound_id:null,display_seconds:16,cooldown_seconds:3}]});
});

test('autoplay recovery resumes the alert sound and then plays speech',async({page})=>{
  const heart=await mockHeart(page);await page.addInitScript(()=>{
    (window as any).__played=[];HTMLMediaElement.prototype.play=function(){(window as any).__player=this;(window as any).__played.push(this.src);return (window as any).__played.length===1?Promise.reject(new DOMException('Blocked','NotAllowedError')):Promise.resolve();};
    AudioContext.prototype.resume=function(){return Promise.resolve();};
  });
  await page.goto('/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation',donation:{id:'d4',user:'Nova',amount:2,text:'Hello again',profile_id:null,created_at:new Date().toISOString(),kind:'donation',alert_sound:sound}}));
  heart.sockets.at(-1)!.send(JSON.stringify({type:'donation_audio',id:'d4',audio_url:'/api/audio/speech-test.wav',duration:1}));
  await page.getByRole('button',{name:'Enable overlay audio'}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(2);
  expect(await page.evaluate(()=>(window as any).__played[1])).toContain(sound.audio_url);
  await page.evaluate(()=>(window as any).__player.dispatchEvent(new Event('ended')));
  await expect.poll(()=>page.evaluate(()=>(window as any).__played.length)).toBe(3);
  expect(await page.evaluate(()=>(window as any).__played[2])).toContain('/api/audio/speech-test.wav');
});

test('supporter and total OBS widgets load real-history snapshots and update on events',async({page})=>{
  const heart=await mockHeart(page);let total=10;
  await page.route(`${HEART}/api/streamer/widget**`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:new URL(route.request().url()).searchParams.get('kind')==='recent'?{recent:{user:'Nova',amount:total,currency:'PLN'}}:{amount:total,currency:'PLN'}}));
  await page.goto('/overlay/?widget=total&currency=PLN');
  await expect(page.getByText(/10\.00/)).toBeVisible();await expect.poll(()=>heart.sockets.length).toBeGreaterThan(0);
  total=30;heart.sockets.at(-1)!.send(JSON.stringify({type:'widget',value:{amount:total,currency:'PLN'}}));
  await expect(page.getByText(/30\.00/)).toBeVisible();
  await page.goto('/overlay/?widget=recent');await expect(page.getByText(/Nova/)).toBeVisible();
  await expect(page.getByText(/30\.00/)).toBeVisible();
});

test('amount-rule controls and widget sources fit a narrow screen',async({page})=>{
  await page.setViewportSize({width:320,height:844});const heart=await mockHeart(page);heart.goals.push(goal);
  await page.goto('/streamer/?tab=voices');await page.getByRole('button',{name:'Add rule'}).click();
  const rule=page.getByRole('group',{name:'Voice rule 1'});await expect(rule.getByLabel('Gap after rule 1')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await page.goto('/streamer/');const card=page.getByRole('article',{name:'Goal New microphone'});await card.getByText('OBS goal overlay').click();
  await expect(card.getByLabel('Browser source for New microphone')).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
});
