import {NATIVE_GENERATION_DEFAULTS} from '../src/components/voice-generation-controls';
import {test,expect} from '@playwright/test';
import type {Profile} from '../src/lib/api';
import {HEART,mockHeart,checkpoint,reference} from './heart-fixture';
import {mockLiveExtras} from './live-extras-fixture';

for(const app of ['studio','streamer'] as const){
  test(`${app} waits for client initialization before exposing interactive task controls`,async({page})=>{
    if(app==='streamer')await mockLiveExtras(page);else await mockHeart(page);
    let release!:()=>void;
    const scripts=new Promise<void>(resolve=>{release=resolve;});
    await page.route('**/_next/**',async route=>{if(new URL(route.request().url()).pathname.endsWith('.js'))await scripts;await route.continue();});
    const path=app==='studio'?'/studio/':'/streamer/?tab=queue';
    await page.goto(path,{waitUntil:'commit'});
    const control=app==='studio'?page.getByRole('textbox',{name:'Script',exact:true}):page.getByRole('tab',{name:'Review queue',exact:true});
    const addVideo=page.getByRole('navigation',{name:'Project workflow',exact:true}).getByRole('button',{name:/^Add a video\b/});
    try{
      await expect(control).toBeVisible();await expect(control).toBeDisabled();
      if(app==='studio'){await expect(addVideo).toBeVisible();await expect(addVideo).toBeDisabled();}
    }finally{release();}
    await expect(control).toBeEnabled();
    if(app==='streamer'){
      await expect(control).toHaveAttribute('aria-selected','true');
      await expect(page.getByRole('region',{name:'Alert review queue',exact:true})).toBeVisible();
    }else{
      await expect(addVideo).toBeEnabled();
      await expect(page.locator('input[type=file][accept="video/mp4,video/webm"]')).toBeEnabled();
      const chooser=page.waitForEvent('filechooser');await addVideo.click();
      await(await chooser).setFiles({name:'Ready video.mp4',mimeType:'video/mp4',buffer:Buffer.from('A local fixture, not a media encode.')});
      await expect(page.locator('.studio-imported-video')).toContainText('Ready video.mp4');
    }
  });
}

test('shows a visible keyboard focus indicator on the custom reference selector',async({page})=>{
  await mockHeart(page);await page.goto('/studio/');
  const select=page.getByRole('combobox',{name:'VOICE REFERENCE',exact:true});
  await expect(select).toBeEnabled();await page.keyboard.press('Tab');await select.focus();
  await expect(select).toBeFocused();
  const focus=await select.evaluate(element=>{const css=getComputedStyle(element);return {visible:element.matches(':focus-visible'),style:css.outlineStyle,width:parseFloat(css.outlineWidth)};});
  expect(focus.visible).toBe(true);expect(focus.style).not.toBe('none');expect(focus.width).toBeGreaterThanOrEqual(2);
});

test('applies a sole saved Polish voice only by explicit choice, including its matching model and saved quality',async({page})=>{
  const heart=await mockHeart(page);
  const polish={...checkpoint,id:'polish-local',name:'Polish local weights',languages:['Polish']};
  const profile:Profile={id:'polish-voice',name:'Polish narrator',reference_id:reference.id,checkpoint_id:polish.id,speed:1.1,generation:{...NATIVE_GENERATION_DEFAULTS,num_step:64,seed:-1,postprocess_output:false,guidance_scale:2}};
  heart.profiles.push(profile);
  await page.route(`${HEART}/api/checkpoints`,route=>route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},json:[checkpoint,polish]}));
  await page.goto('/studio/?checkpoint=omnivoice');
  const choice=page.getByRole('combobox',{name:'Saved voice profile',exact:true});
  const shortcut=page.getByRole('button',{name:'Use saved voice: Polish narrator',exact:true});
  await expect(shortcut).toBeEnabled();await expect(choice).toHaveValue('');
  await expect(page.getByRole('combobox',{name:'Speech model',exact:true})).toHaveValue(checkpoint.id);
  expect(heart.requests).toEqual([]);
  await shortcut.click();
  await expect(choice).toHaveValue(profile.id);
  const customVoice=page.locator('.studio-custom-voice');
  await expect(customVoice).toHaveJSProperty('open',false);
  await customVoice.locator('summary').first().click();
  await expect(page.getByRole('combobox',{name:'Speech model',exact:true})).toHaveValue(polish.id);
  await expect(shortcut).toHaveCount(0);
  await page.getByRole('button',{name:'Quick test',exact:true}).click();
  await expect.poll(()=>heart.requests.filter(item=>item.path==='/api/synthesize').length).toBe(1);
  const synthesis=heart.requests.find(item=>item.path==='/api/synthesize')!.body;
  expect(synthesis.checkpoint_id).toBe(polish.id);
  expect(synthesis.reference_id).toBe(reference.id);
  expect((synthesis.generation as {num_step:number}).num_step).toBe(64);
});
