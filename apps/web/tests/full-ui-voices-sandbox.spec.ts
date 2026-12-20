import {test,expect} from '@playwright/test';
import {mockSpeechSandbox} from './speech-sandbox-fixture';
import {mockHeart} from './heart-fixture';

for(const mode of ['Simple','Advanced'] as const) for(const width of [1440,390]) {
  test(`keeps the main donation action ahead of optional controls in ${mode} at ${width}px`,async({page})=>{
    await page.setViewportSize({width,height:1000});
    const heart=await mockSpeechSandbox(page);
    await page.goto('/sandbox/?tab=tts');
    await page.getByRole('button',{name:mode,exact:true}).click();
    await page.getByRole('combobox',{name:'What would you like to test?'}).selectOption('donation');
    const options=page.getByRole('button',{name:'Options',exact:true});
    const run=page.getByRole('button',{name:'Test donation',exact:true});
    await expect(run).toBeEnabled();
    const buttonBox=await run.boundingBox(),optionsBox=await options.boundingBox();
    expect(optionsBox!.y).toBeGreaterThanOrEqual(buttonBox!.y+buttonBox!.height-1);
    await page.getByRole('textbox',{name:'Sandbox message',exact:true}).fill('Check these test options first.');
    const dialog=page.getByRole('dialog',{name:'Private test options'});
    await expect(dialog).not.toBeVisible();
    await options.click();
    await dialog.getByRole('tab',{name:'Text & pronunciation'}).click();
    await dialog.getByRole('checkbox',{name:'Prepare text before speech'}).check();
    await dialog.getByRole('button',{name:'Done',exact:true}).click();
    await expect(options).toBeFocused();
    expect(heart.requests).toEqual([]);
    await run.click();
    await expect.poll(()=>heart.requests.length).toBe(1);
    expect(heart.requests[0]).toMatchObject({path:'/api/sandbox/prepare',body:{text:'Check these test options first.',analysis:{enabled:true}}});
    expect(heart.liveRequests).toEqual([]);
  });
}

for(const width of [390,320]) test(`first-voice guide reads top to bottom with usable text and links at ${width}px`,async({page},testInfo)=>{
  await page.setViewportSize({width,height:1000});await mockHeart(page,{interfaceMode:'simple'});
  await page.goto('/voices/');
  const entry=page.getByRole('region',{name:'Your voice collection starts here'});
  const guide=entry.getByRole('list',{name:'Create your first voice',exact:true});
  const steps=guide.getByRole('listitem');await expect(steps).toHaveCount(3);
  const bounds=await steps.evaluateAll(items=>items.map(item=>{const rect=item.getBoundingClientRect();return {left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom};}));
  expect(bounds[1].top).toBeGreaterThanOrEqual(bounds[0].bottom);expect(bounds[2].top).toBeGreaterThanOrEqual(bounds[1].bottom);
  expect(Math.abs(bounds[0].left-bounds[2].left)).toBeLessThan(1);
  for(const item of await steps.all()){
    const icon=await item.locator('.process-guide-icon').boundingBox(),copy=await item.locator('.process-guide-copy').boundingBox();
    expect(copy!.x).toBeGreaterThanOrEqual(icon!.x+icon!.width+4);
  }
  for(const detail of await guide.locator('.process-guide-copy > span').all())expect(await detail.evaluate(element=>parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(13);
  for(const link of await entry.getByRole('link').all())expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath(`first-voice-${width}.png`)});
});
