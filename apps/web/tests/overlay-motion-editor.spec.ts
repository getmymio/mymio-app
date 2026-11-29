import {expect,test} from '@playwright/test';
import {appearance,HEART,mockHeart,silentWav} from './heart-fixture';
import {headMotionOptions,overlayEntryOptions,overlayExitOptions,overlayTextOptions} from '../src/lib/overlay-options';

const workspace=process.env.MYMIO_MOTION_BASE??'';
const editor=workspace+'/streamer/?tab=overlay';
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+uQiUAAAAASUVORK5CYII=','base64');
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');

test('head changes can be rehearsed, cancelled and saved with a cloned voice overlay',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(editor);
  await page.getByRole('button',{name:'Avatar',exact:true}).click();
  await page.getByRole('button',{name:'Choose overlay avatar'}).click();
  await page.getByTitle('Plocek',{exact:true}).click();
  await page.getByRole('button',{name:'Edit talking head'}).click();
  const modal=page.getByRole('dialog',{name:'Edit talking head'});
  await modal.getByLabel('Talking movement').selectOption('nod');
  await modal.getByRole('button',{name:'Cancel'}).click();
  await expect(page.locator('.overlay-stage .talking-head')).toHaveAttribute('data-head-motion','classic');
  await page.getByRole('button',{name:'Edit talking head'}).click();
  await modal.getByLabel('Head frame').selectOption('circle');
  await modal.getByRole('button',{name:'Emphatic',exact:true}).click();
  for(const [mode] of headMotionOptions){
    await modal.getByLabel('Talking movement').selectOption(mode);
    await expect(modal.locator('.talking-head')).toHaveAttribute('data-head-motion',mode);
    if(mode!=='still'&&mode!=='classic')await expect(modal.locator('.head-posture')).not.toHaveCSS('transform','none');
  }
  await modal.getByText('Framing and color',{exact:true}).click();
  await modal.getByLabel('Hair color').fill('#775533');
  await modal.getByLabel('Skin tone').fill('#ce9275');
  await modal.getByLabel('Avatar main color').fill('#007755');
  await expect(modal.locator('.head-swatch svg [fill="#775533"]').first()).toBeVisible();
  await modal.getByLabel('Mirror portrait').check();
  await modal.getByRole('slider',{name:'Portrait zoom',exact:true}).press('End');
  await expect(modal.locator('.talking-head .reactive-avatar')).toHaveAttribute('data-state','talking');
  await modal.getByRole('button',{name:'Apply head changes'}).click();
  await expect(page.locator('.overlay-stage .talking-head')).toHaveAttribute('data-frame','circle');
  await page.getByRole('button',{name:'Save changes',exact:true}).click();
  await expect.poll(()=>heart.requests.find(r=>r.path==='/api/live/appearance')?.body).toMatchObject({
    head_motion:'tilt',head_flip:true,head_frame:'circle',head_zoom:2,head_hair:'#775533',head_skin:'#ce9275',head_color:'#007755',
  });
});

test('one uploaded picture moves distinctly with real speech amplitude and remains still on reduced motion',async({page})=>{
  const heart=await mockHeart(page),wav=silentWav(12);
  for(let i=44;i<wav.length;i+=2)wav.writeInt16LE(Math.round(7500*Math.sin((i-44)*Math.PI*330/24000)),i);
  await page.route(HEART+'/api/audio/voice.wav',r=>r.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:wav}));
  await page.goto(workspace+'/overlay/');await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.locator('body').click({position:{x:2,y:2},force:true});
  const socket=heart.sockets.at(-1)!;
  const custom={...appearance,custom_assets:['data:image/png;base64,'+png.toString('base64')]};
  const now=new Date(),id='long-single-portrait';
  socket.send(JSON.stringify({type:'appearance',appearance:custom}));
  socket.send(JSON.stringify({type:'donation',donation:{id,user:'Ada',amount:2,currency:'PLN',text:'Witam!',created_at:now.toISOString(),display_seconds:15}}));
  socket.send(JSON.stringify({type:'donation_audio',id,audio_url:'/api/audio/voice.wav',duration:12}));
  const photo=page.getByRole('img',{name:'Custom reactive avatar'});
  await expect(photo).toHaveAttribute('data-asset-mode','single-image');await expect(page.locator('.overlay-stage')).toHaveClass(/is-speaking/);
  const head=page.locator('.talking-head'),posture=head.locator('.head-posture'),poses=new Set<string>();
  for(const mode of ['sway','nod','spring','drift','tilt','pulse']){
    socket.send(JSON.stringify({type:'appearance',appearance:{...custom,head_motion:mode}}));
    await expect(head).toHaveAttribute('data-head-motion',mode);
    await expect.poll(()=>posture.evaluate(el=>el.style.transform)).not.toBe('none');
    poses.add(await posture.evaluate(el=>el.style.transform));
  }
  expect(poses.size).toBe(6);
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(posture).toHaveCSS('transform','none');
  await expect(photo).toBeVisible();
});

test('the head editor supports individual GIF mouth states, reordering and a still reduced-motion fallback',async({page})=>{
  await mockHeart(page);
  await page.goto(editor);
  await page.getByRole('button',{name:'Avatar',exact:true}).click();
  await page.getByRole('button',{name:'Edit talking head'}).click();
  const modal=page.getByRole('dialog',{name:'Edit talking head'});
  await modal.getByText('Custom mouth images',{exact:true}).click();
  await modal.locator('input[type=file]').evaluate(input=>input.dispatchEvent(new Event('cancel',{bubbles:true})));
  await expect(modal).toBeVisible();
  const [first]=await Promise.all([page.waitForEvent('filechooser'),modal.getByRole('button',{name:'Add idle image'}).click()]);
  await first.setFiles({name:'idle.png',mimeType:'image/png',buffer:png});
  await expect(modal.locator('.head-state-list li')).toHaveCount(1);
  const [second]=await Promise.all([page.waitForEvent('filechooser'),modal.getByRole('button',{name:'Add mouth state'}).click()]);
  await second.setFiles({name:'speech.gif',mimeType:'image/gif',buffer:gif});
  await expect(modal.locator('.head-state-list li')).toHaveCount(2);
  await modal.getByRole('button',{name:'Normal',exact:true}).click();
  await expect(modal.getByAltText('Custom reactive avatar')).toHaveAttribute('src',/^data:image\/gif/);
  await modal.getByRole('button',{name:'Move Talking earlier'}).click();
  await modal.getByRole('button',{name:'Idle',exact:true}).click();
  await expect(modal.getByAltText('Custom reactive avatar')).toHaveAttribute('src',/^data:image\/gif/);
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(modal.getByAltText('Custom reactive avatar')).toHaveAttribute('src',/^data:image\/png/);
  await modal.getByRole('button',{name:'Remove Idle image'}).click();
  await expect(modal.locator('.head-state-list li')).toHaveCount(1);
});

test('all saved overlay animation choices are offered and spotlight follows real word timings',async({page})=>{
  const heart=await mockHeart(page);
  await page.goto(editor);
  await page.getByText('Text and alert animations', {exact:true}).click();
  for(const [label,options] of [
    ['Alert entry animation',overlayEntryOptions],['Alert exit animation',overlayExitOptions],['Text reveal animation',overlayTextOptions],
  ] as const){
    await expect(page.getByLabel(label,{exact:true}).locator('option')).toHaveText(options.map(([,name])=>name));
  }
  await page.addInitScript(()=>{
    const start=HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play=function(){Object.assign(window,{spotlightAudio:this});return start.call(this);};
  });
  await page.route(HEART+'/api/audio/spotlight.wav',r=>r.fulfill({headers:{'Access-Control-Allow-Origin':'*'},contentType:'audio/wav',body:silentWav(8)}));
  await page.goto(workspace+'/overlay/');
  await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
  await page.locator('body').click({position:{x:2,y:2},force:true});
  const now=new Date(),id='spotlight';
  heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id,user:'Ada',amount:3,currency:'PLN',text:'Dobry wieczór!',created_at:now.toISOString(),delivered_at:now.toISOString(),expires_at:new Date(+now+10000).toISOString(),display_seconds:9,
    appearance:{...appearance,enter_animation:'iris',exit_animation:'fold',text_animation:'spotlight',head_motion:'sway',head_frame:'rounded'}},
    outcome:{type:'donation_audio',id,audio_url:'/api/audio/spotlight.wav',duration:8,word_timing:'audio',words:[{word:'Dobry',start:0,end:2},{word:'wieczór!',start:4,end:7}]}}));
  const stage=page.locator('.overlay-stage');
  await expect(stage).toHaveCSS('animation-name','overlay-motion-iris');
  await expect(stage.locator('[data-highlighted=true]')).toHaveText('Dobry ');
  await page.evaluate(()=>{(window as unknown as {spotlightAudio:HTMLMediaElement}).spotlightAudio.currentTime=2.5;});
  await expect(stage.locator('[data-highlighted=true]')).toHaveCount(0);
  await page.evaluate(()=>{(window as unknown as {spotlightAudio:HTMLMediaElement}).spotlightAudio.currentTime=4.5;});
  await expect(stage.locator('[data-highlighted=true]')).toHaveText('wieczór! ');
  await expect(stage).toHaveAttribute('data-timing','aligned');
  await page.emulateMedia({reducedMotion:'reduce'});
  await expect(stage).toHaveCSS('animation-name','none');
});

test('new stage and caption effects actually animate the OBS source through entry and exit',async({page})=>{
  const heart=await mockHeart(page);
  const entries=['wipe','iris','drop','swing','unfold','glide-right','iris'];
  const exits=['wipe','iris','drop','tilt','fold','wipe','iris'];
  const exitKeyframes=['wipe','iris','drop-out','tilt-out','unfold','wipe','iris'];
  const words=['wipe','pop','tilt','glide','roll','stretch','blur'];
  const properties=['clip-path','scale','rotate','translate','rotate','scale','filter'];
  for(const [i,entry] of entries.entries()){
    await page.goto(workspace+'/overlay/');
    await expect(page.locator('.obs-overlay')).toHaveAttribute('data-connected','true');
    const now=new Date(),id='motion-'+i;
    heart.sockets.at(-1)!.send(JSON.stringify({type:'live_delivery',donation:{id,user:'Ada',amount:5,currency:'PLN',
      text:'Dzięki za wspólny stream. Widzimy się jutro o tej samej porze.',created_at:now.toISOString(),
      delivered_at:now.toISOString(),expires_at:new Date(+now+1800).toISOString(),display_seconds:2,
      appearance:{...appearance,enter_animation:entry,exit_animation:exits[i],text_animation:words[i],enter_ms:100,exit_ms:700,text_reveal_ms:230}},
      outcome:{type:'donation_audio',id,audio_url:null}}));
    const stage=page.locator('.overlay-stage');
    await expect(stage).toHaveCSS('animation-name','overlay-motion-'+entry);
    const upcoming=stage.locator('.overlay-word[data-revealed=false]').last();
    await expect(upcoming).not.toHaveCSS(properties[i],'none');
    await expect(upcoming).toHaveCSS('transition-duration','0.23s');
    await expect(page.locator('.overlay-stage.is-exiting')).toHaveCSS('animation-name','overlay-motion-'+exitKeyframes[i]);
  }
});
