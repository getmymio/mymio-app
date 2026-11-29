import { test, expect } from '@playwright/test';
import { HEART, mockHeart, silentWav } from './heart-fixture';
import type { Route } from '@playwright/test';

// These playback controls exercise a returning streamer who enabled local audio.
test.beforeEach(async({page})=>{
  await page.addInitScript(()=>{if(localStorage.getItem('mymio.live.monitor-muted')===null)localStorage.setItem('mymio.live.monitor-muted','false');});
});

const donation = (id: string, user: string) => ({ id, user, amount: 10, text: `A message from ${user}.`, profile_id: 'test-voice', created_at: '2026-11-03T12:00:00Z' });

test('Launchpad mutes the live overlay and skips only the matching delivery',async({page})=>{
  const heart=await mockHeart(page);
  const bedUrl='/api/live/background-sounds/control-bed/audio';
  await page.route(HEART+bedUrl,route=>route.fulfill({headers:{'access-control-allow-origin':'*'},contentType:'audio/wav',body:silentWav(5)}));
  await page.addInitScript(()=>{
    const create=AudioContext.prototype.createGain;
    AudioContext.prototype.createGain=function(){
      const output=create.call(this);
      Object.assign(window,{groundControlOutput:output});
      return output;
    };
    const beds:HTMLMediaElement[]=[];
    Object.assign(window,{groundControlBeds:beds});
    const play=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){
      if(this.getAttribute('src')?.includes('/background-sounds/'))beds.push(this);
      return play.call(this);
    };
  });
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.locator('body').click({position:{x:2,y:2},force:true});
  const send=(frame:unknown)=>heart.sockets.at(-1)!.send(JSON.stringify(frame));
  const stage=page.locator('.overlay-stage');
  const volume=()=>page.evaluate(()=>(window as unknown as {groundControlOutput?:GainNode}).groundControlOutput?.gain.value);
  const bedPlaying=()=>page.evaluate(()=>(window as unknown as {groundControlBeds:HTMLMediaElement[]}).groundControlBeds.some(audio=>!audio.paused&&!audio.muted));
  const item={...donation('first-control-alert','Uno'),delivered_at:new Date().toISOString(),expires_at:new Date(Date.now()+60000).toISOString(),
    background_sound:{id:'control-bed',name:'Test bed',audio_url:bedUrl,duration:5,volume:.3,loop:true}};
  const frame={type:'live_delivery',donation:item,outcome:{type:'donation_audio',id:item.id,audio_url:'/api/audio/timeline-test.wav',duration:4}};
  send({type:'connected',version:2,queue_paused:false,queue_muted:true,active_delivery:frame});
  await expect(stage).toBeVisible();
  await expect.poll(volume).toBe(0);
  expect(await bedPlaying()).toBe(false);
  send({type:'queue_status',paused:false,muted:false});
  await expect.poll(volume).toBe(1);
  await expect.poll(bedPlaying).toBe(true);
  send({type:'queue_status',paused:false,muted:true});
  await expect.poll(volume).toBe(0);
  await expect.poll(bedPlaying).toBe(false);
  send({type:'alert_skipped',id:item.id,delivered_at:new Date(Date.parse(item.delivered_at)-1).toISOString()});
  await expect(stage).toBeVisible();
  send({type:'alert_skipped',id:item.id,delivered_at:item.delivered_at});
  await expect(stage).toHaveCount(0);
  send(frame);
  // An out-of-order delivery frame cannot resurrect the alert that was just skipped.
  const second={...item,id:'second-control-alert',text:'This is the next alert.'};
  send({type:'live_delivery',donation:second,outcome:{type:'donation_error',id:second.id,message:'Visual alert'}});
  await expect(stage.getByText(second.text)).toBeVisible();
});

test('unlocking a suspended audio context plays the current alert sound and cloned speech once in order', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.addInitScript(() => {
    const nativeResume = AudioContext.prototype.resume;
    const nativePlay = HTMLMediaElement.prototype.play;
    let firstResume: (() => void) | undefined;
    let locked = true;
    Object.defineProperty(AudioContext.prototype, 'state', { get: () => locked ? 'suspended' : 'running' });
    AudioContext.prototype.resume = function () {
      if (locked && !firstResume) return new Promise<void>(resolve => { firstResume = resolve; });
      locked = false;
      firstResume?.();
      return nativeResume.call(this);
    };
    const played: string[] = [];
    Object.assign(window, { playedSources: played });
    HTMLMediaElement.prototype.play = function () {
      played.push(this.getAttribute('src') ?? '');
      return nativePlay.call(this);
    };
  });
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  const send = (value: unknown) => heart.sockets.at(-1)!.send(JSON.stringify(value));
  const sound = '/api/live/sounds/intro/audio', speech = '/api/audio/speech-test.wav';
  send({ type: 'donation', donation: { ...donation('permission', 'First'), alert_sound: { audio_url: sound } } });
  send({ type: 'donation_audio', id: 'permission', audio_url: speech });
  await page.getByRole('button', { name: 'Enable overlay audio' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as {playedSources:string[]}).playedSources))
    .toEqual([sound, speech].map(path => 'http://127.0.0.1:8765' + path));
});

test('a pending settings fetch cannot undo a newer live pause', async ({ page }) => {
  const heart = await mockHeart(page);
  let deliverSnapshot!: (route: Route) => void;
  const snapshot = new Promise<Route>(resolve => { deliverSnapshot = resolve; });
  await page.route('**/api/live/queue/settings', route => { deliverSnapshot(route); });
  await page.goto('/overlay/');
  const overlay = page.locator('.obs-overlay');
  await expect(overlay).toHaveAttribute('data-connected', 'true');
  heart.sockets.at(-1)!.send(JSON.stringify({type:'connected',version:1}));
  const held = await snapshot;
  heart.sockets.at(-1)!.send(JSON.stringify({type:'queue_status', paused:true}));
  await expect(overlay).toHaveAttribute('data-queue-paused', 'true');
  await held.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:{paused:false}});
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(overlay).toHaveAttribute('data-queue-paused', 'true', { timeout:1000 });
});

test('animated donation words wait for the spoken line after the intro sound', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.addInitScript(() => {
    const nativePlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      Object.assign(window,{cuePlayer:this});
      return nativePlay.call(this);
    };
  });
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.locator('body').click({position:{x:2,y:2},force:true});
  const send=(value:unknown)=>heart.sockets.at(-1)!.send(JSON.stringify(value));
  const line={...donation('intro-clock','Ewa'),text:'Gramy dalej razem.',appearance:{text_animation:'words'},
    delivered_at:new Date(Date.now()-1700).toISOString(),expires_at:new Date(Date.now()+11000).toISOString(),display_seconds:8,
    alert_sound:{audio_url:'/api/live/sounds/intro/audio'}};
  send({type:'donation',donation:line});
  send({type:'donation_audio',id:line.id,audio_url:'/api/audio/speech-test.wav',duration:1,word_timing:'audio',words:[
    {word:'Gramy',start:0,end:.4},{word:'dalej',start:.4,end:.7},{word:'razem.',start:.7,end:1},
  ]});
  const played=()=>page.evaluate(()=>{
    const media=(window as unknown as {cuePlayer?:HTMLMediaElement}).cuePlayer;
    return Boolean(media?.src.endsWith('/sounds/intro/audio') && media.currentTime>.1);
  });
  await expect.poll(played,{intervals:[20,30,50]}).toBe(true);
  await expect(page.locator('.overlay-word[data-revealed="true"]')).toHaveCount(0);
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await expect(page.locator('.overlay-word[data-revealed="true"]')).toHaveCount(3);
  await expect(page.locator('.overlay-stage')).not.toHaveClass(/is-speaking/);
  await expect(page.locator('.overlay-word[data-revealed="true"]')).toHaveCount(3);
});

test('a reconnected OBS source respects manual and scene pauses independently', async ({ page }) => {
  const heart = await mockHeart(page);
  let settingsReads = 0;
  await page.route('**/api/live/queue/settings', route => { settingsReads++; return route.fallback(); });
  await page.goto('/overlay/');
  const overlay = page.locator('.obs-overlay');
  await expect(overlay).toHaveAttribute('data-connected','true');
  const send = (value: unknown) => heart.sockets.at(-1)!.send(JSON.stringify(value));
  send({type:'connected',version:1,queue_paused:true,scene_paused:true});
  await expect(overlay).toHaveAttribute('data-queue-paused','true');
  send({type:'queue_status',paused:false});
  send({type:'donation',donation:donation('scene-held','Held alert')});
  await expect(overlay).toHaveAttribute('data-queue-paused','true');
  await expect(page.locator('.overlay-donor')).toHaveCount(0);
  await heart.sockets.at(-1)!.close();
  await expect(overlay).toHaveAttribute('data-connected','false');
  await expect(overlay).toHaveAttribute('data-connected','true');
  send({type:'connected',version:1,queue_paused:true,scene_paused:false});
  send({type:'scene_policy',paused:false});
  await expect(overlay).toHaveAttribute('data-queue-paused','true');
  send({type:'queue_status',paused:false});
  await expect(page.locator('.overlay-donor')).toContainText('Held alert');
  expect(settingsReads).toBe(0);
});

test('typewriter speech reuses grapheme segmentation while the media clock advances', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.addInitScript(() => {
    const native = Intl.Segmenter.prototype.segment;
    const counters = { sentinel:0 };
    Object.assign(window, { counters });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      Object.assign(window, { observedPlayer: this });
      return play.call(this);
    };
    Intl.Segmenter.prototype.segment = function (input:string) {
      if (input === 'Słuchajcie') counters.sentinel++;
      return native.call(this,input);
    };
  });
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  await page.locator('body').click({ position: { x: 2, y: 2 }, force:true });
  const send=(value:unknown)=>heart.sockets.at(-1)!.send(JSON.stringify(value));
  const count=()=>page.evaluate(()=>(window as unknown as {counters:{sentinel:number}}).counters.sentinel);
  const line='Słuchajcie 👩‍💻 gramy do końca.';
  send({ type:'donation',donation:{ ...donation('graphemes','Ania'), text:line, appearance:{typography:'neon',text_animation:'typewriter'} } });
  send({ type:'donation_audio',id:'graphemes',audio_url:'/api/audio/timeline-test.wav' });
  await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  const first=await count();
  const elapsed=()=>page.evaluate(()=>(window as unknown as {observedPlayer:HTMLMediaElement}).observedPlayer.currentTime);
  const start=await elapsed();
  await expect.poll(elapsed).toBeGreaterThan(start + 0.8);
  expect(first).toBeGreaterThan(0);
  expect(await count()).toBe(first);
});

test('muting the local monitor preserves OBS audio and survives reopening the dashboard', async ({ page,context }) => {
  const heart=await mockHeart(page);
  await page.addInitScript(() => {
    const createGain = AudioContext.prototype.createGain;
    const play = HTMLMediaElement.prototype.play;
    const probe:{gain?:GainNode;plays:number} = {plays:0};
    Object.assign(window,{monitorProbe:probe});
    AudioContext.prototype.createGain = function () { return probe.gain = createGain.call(this); };
    HTMLMediaElement.prototype.play = function () { probe.plays++; return play.call(this); };
  });
  const monitor=page.getByRole('region',{name:'Live alert monitor',exact:true});
  await page.goto('/live/');
  await expect(monitor.getByText('Connected',{exact:true})).toBeVisible();
  await monitor.locator('.checker-canvas').click();
  await monitor.getByRole('button',{name:'Mute this monitor'}).click();
  await expect.poll(()=>page.evaluate(()=>(window as unknown as {monitorProbe:{gain:GainNode}}).monitorProbe.gain.gain.value)).toBeLessThan(0.001);

  const source=await context.newPage();
  const obs=await mockHeart(source);
  await source.goto('/overlay/');
  await expect(source.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await source.locator('body').click({position:{x:2,y:2},force:true});
  const event=JSON.stringify({type:'donation',donation:donation('mute-test','Ada')});
  const audio=JSON.stringify({type:'donation_audio',id:'mute-test',audio_url:'/api/audio/speech-test.wav'});
  const receive=source.waitForResponse(response=>response.url().endsWith('/api/audio/speech-test.wav') && response.ok());
  obs.sockets.at(-1)!.send(event); obs.sockets.at(-1)!.send(audio);
  await receive;
  await expect(source.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  await source.close();

  await page.reload();
  await expect(monitor.getByRole('button',{name:'Mute this monitor'})).toHaveAttribute('aria-pressed','true');
  await expect(monitor.getByText('Connected',{exact:true})).toBeVisible();
  heart.sockets.at(-1)!.send(event); heart.sockets.at(-1)!.send(audio);
  await expect(monitor.getByText('Preview audio muted for this alert')).toBeVisible();
  expect(await page.evaluate(()=>(window as unknown as {monitorProbe:{plays:number}}).monitorProbe.plays)).toBe(0);
});

test('queues overlapping spoken alerts without changing the active donor', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/live/');
  const monitor=page.getByRole('region',{name:'Live alert monitor',exact:true});
  await expect(monitor.getByText('Connected',{exact:true})).toBeVisible();
  await monitor.locator('.checker-canvas').click();
  const send = (value: unknown) => heart.sockets.forEach(socket => socket.send(JSON.stringify(value)));
  send({ type: 'donation', donation: donation('alice', 'Alice') });
  send({ type: 'donation_audio', id: 'alice', audio_url: '/api/audio/timeline-test.wav' });
  await expect(page.locator('.overlay-preview-footer')).toContainText('Playing generated voice');
  send({ type: 'donation', donation: donation('bob', 'Bob') });
  send({ type: 'donation_audio', id: 'bob', audio_url: '/api/audio/speech-test.wav' });
  await expect(page.locator('.overlay-donor')).toContainText('Alice');
  await expect(page.locator('.overlay-message')).toContainText('A message from Alice.');
  await expect(page.locator('.overlay-donor')).toContainText('Bob', { timeout: 8000 });
  await expect(page.locator('.overlay-message')).toContainText('A message from Bob.');
  await expect(page.locator('.overlay-preview-footer')).toContainText('Alert finished');
});

test('a visual-only browser-source alert reveals its full message and uses shared appearance', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.goto('/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected', 'true');
  const send = (value: unknown) => heart.sockets.at(-1)!.send(JSON.stringify(value));
  send({ type: 'donation', donation: donation('visual', 'River') });
  send({ type: 'donation_error', id: 'visual', message: 'Visual test delivered.' });
  await expect(page.locator('.overlay-message')).toContainText('A message from River.');
  expect(await page.locator('.overlay-message > span').evaluateAll(elements => elements.every(element => getComputedStyle(element).opacity === '1'))).toBe(true);
  expect(await page.locator('body').evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  send({ type: 'appearance', appearance: { avatar: 'owl', visualizer: 'avatar', typography: 'comic', accent: '#ef957f', width: 720, align: 'center', font_size: 36, custom_assets: [] } });
  await expect(page.locator('.overlay-stage')).toHaveClass(/text-comic/);
  await expect(page.getByRole('img', { name: 'Holographic Owl, idle', exact: true })).toBeVisible();
});

test('autoplay recovery preserves queued audio and navigation closes the audio context', async ({ page }) => {
  const heart = await mockHeart(page);
  await page.addInitScript(() => {
    const original = HTMLMediaElement.prototype.play;
    let first = true;
    HTMLMediaElement.prototype.play = function () {
      if (first) { first = false; return Promise.reject(new DOMException('Test autoplay block', 'NotAllowedError')); }
      return original.call(this);
    };
    const close = AudioContext.prototype.close;
    AudioContext.prototype.close = function () {
      (window as unknown as { closedContexts: number }).closedContexts = ((window as unknown as { closedContexts?: number }).closedContexts ?? 0) + 1;
      return close.call(this);
    };
  });
  await page.goto('/live/');
  const monitor=page.getByRole('region',{name:'Live alert monitor',exact:true});
  await expect(monitor.getByText('Connected',{exact:true})).toBeVisible();
  await monitor.locator('.checker-canvas').click();
  const send = (value: unknown) => heart.sockets.forEach(socket => socket.send(JSON.stringify(value)));
  send({ type: 'donation', donation: donation('first', 'First') });
  send({ type: 'donation_audio', id: 'first', audio_url: '/api/audio/timeline-test.wav' });
  await expect(page.getByRole('button', { name: 'Enable preview audio', exact: true })).toBeVisible();
  send({ type: 'donation', donation: donation('next', 'Next') });
  send({ type: 'donation_audio', id: 'next', audio_url: '/api/audio/speech-test.wav' });
  await page.getByRole('button', { name: 'Enable preview audio', exact: true }).click();
  await expect(monitor.locator('.overlay-donor')).toContainText('First');
  await expect(monitor.locator('.overlay-preview-footer')).toContainText('Playing generated voice');
  await expect(monitor.locator('.overlay-donor')).toContainText('Next', { timeout: 8000 });
  await page.getByRole('link', { name: 'Video editor', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Script', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { closedContexts?: number }).closedContexts ?? 0)).toBeGreaterThan(0);
  await expect(page.locator('.overlay-stage')).toHaveCount(0);
});
